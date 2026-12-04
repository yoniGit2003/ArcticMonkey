// -----
// The watermark pipeline over a source MP4 (podcast download or the phase-3 HLS remux):
//
//   1. read the moov (front or back of the file) -> sample tables
//   2. the VIDEO is copied: cut at keyframes into ~chunkSeconds pieces, JS writes moof+mdat
//      straight from the source bytes (never through ffmpeg)
//   3. the AUDIO carries the mark: the AAC track is decoded, watermarked and encoded again in
//      95 s pieces on the worker pool (lib/audio_pipeline.js) and interleaved with the video
//   4. output = init (source video entry, new audio entry) + fragments in order
//
// The audio mark is the only mark. A lecture whose audio cannot be marked (no audio track, not
// AAC-LC mono/stereo, irregular frames) is passed on UNMARKED, and the job log says so.
// (The old video mark lives in legacy/video_mark/, outside the extension.)
//
// Runs in the extension (offscreen document, ffmpeg.wasm Runner, OPFS file) and in Node for the
// tests (same wasm core, file on disk). `ff` must provide async writeFile/readFile/deleteFile/exec.
// -----
import { parseMoov, buildInit, buildFragment, sampleDuration } from "./mp4.js";
import { AudioMarker, readSamples } from "./audio_pipeline.js";
import { slotSigns } from "./audiomark.js";
import { makePayload } from "./payload.js";

export const DEFAULTS = { key: 1234, audio: true, audioDepth: 1.0, audioBitrate: 128, chunkSeconds: 10 };

/** seconds -> m:ss or h:mm:ss */
export function fmtTime(sec) {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return (h ? `${h}:${String(m).padStart(2, "0")}` : String(m)) + ":" + String(s).padStart(2, "0");
}

/** Round-robin pool over several ffmpeg instances (each a worker in Chrome): run(fn) waits for a free one. */
const RESTART_AFTER = 50;
class Pool {
  constructor(ffs) { this.free = [...ffs]; this.waiters = []; this.size = ffs.length; }
  acquire() { return this.free.length ? Promise.resolve(this.free.pop()) : new Promise((res) => this.waiters.push(res)); }
  release(ff) { const w = this.waiters.shift(); if (w) w(ff); else this.free.push(ff); }
  // The ffmpeg.wasm core does not give all memory back after an exec and dies with "memory access
  // out of bounds" after about 150 of them (measured: decode-only and encode-only loops both).
  // A worker that has done RESTART_AFTER execs is therefore started afresh before its next job.
  async run(fn) {
    const ff = await this.acquire();
    try {
      if (ff.restart && ff.execs >= RESTART_AFTER) await ff.restart();
      return await fn(ff);
    } finally { this.release(ff); }
  }
}

/** Find and read the moov box of a source. source: { size, slice(start, end) -> Promise<Uint8Array> } */
export async function readMoov(source) {
  let pos = 0;
  while (pos + 16 <= source.size) {
    const head = await source.slice(pos, Math.min(pos + 16, source.size));
    const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
    let size = dv.getUint32(0, false);
    const type = String.fromCharCode(...head.subarray(4, 8));
    if (size === 1) size = Number(dv.getBigUint64(8, false));
    else if (size === 0) size = source.size - pos;
    if (type === "moov") return source.slice(pos, pos + size);
    if (size < 8) throw new Error("corrupt MP4 (bad box size)");
    pos += size;
  }
  throw new Error("no moov box found: not an MP4?");
}

/** Piece boundaries: [{ from, to }) in video sample indices (decode order), cut at keyframes. */
export function planPieces(video, chunkSeconds) {
  const bounds = [0];
  let target = video.dts[0] + chunkSeconds * video.timescale;
  for (let s = 1; s < video.n; s++) {
    if (video.sync[s] && video.dts[s] >= target) { bounds.push(s); target = video.dts[s] + chunkSeconds * video.timescale; }
  }
  bounds.push(video.n);
  const pieces = [];
  for (let i = 0; i + 1 < bounds.length; i++) pieces.push({ from: bounds[i], to: bounds[i + 1] });
  return pieces;
}

/** Audio samples whose presentation time falls in [pts(from), pts(to)) of the video piece. */
function audioRange(video, audio, piece, cursor) {
  const vt = (s) => (s < video.n ? (video.dts[s] + video.cts[s]) / video.timescale : Infinity);
  const start = piece.from === 0 ? -Infinity : vt(piece.from);
  const end = piece.to >= video.n ? Infinity : vt(piece.to);
  let a = cursor;
  while (a < audio.n && (audio.dts[a] + audio.cts[a]) / audio.timescale < start) a++;
  const from = a;
  while (a < audio.n && (audio.dts[a] + audio.cts[a]) / audio.timescale < end) a++;
  return { from, to: a };
}

/**
 * Run the whole thing. Calls write(bytes) in file order. Returns stats.
 * @param {object} o  { source, ff | ffs: [...], fp, onProgress(frac, stage), write(bytes), ...DEFAULTS overrides, log(line) }
 * With several ffmpeg instances (one worker each in Chrome) the audio pieces are decoded and
 * encoded in parallel, a few pieces ahead of the write position.
 */
export async function watermarkSource(o) {
  const p = { ...DEFAULTS, ...o };
  const { source, fp, write, log = () => {}, onProgress = () => {} } = p;
  const pool = new Pool(p.ffs && p.ffs.length ? p.ffs : [p.ff]);
  const moov = await readMoov(source);
  const info = parseMoov(moov);
  const video = info.tracks.find((t) => t.handler === "vide");
  const audio = info.tracks.find((t) => t.handler === "soun") || null;
  if (!video) throw new Error("the source has no video track");
  const W = video.width, H = video.height;
  const pieces = planPieces(video, p.chunkSeconds);
  const durationSec = (video.dts[video.n - 1] + sampleDuration(video, video.n - 1) - video.dts[0]) / video.timescale;
  log(`source: ${W}x${H}, ${video.n} frames, ${durationSec.toFixed(1)} s, video timescale ${video.timescale}, audio ${audio ? `${audio.n} frames @ ${audio.timescale}` : "none"}`);
  log(`${pieces.length} video pieces of ~${p.chunkSeconds} s, ${pool.size} ffmpeg worker(s)`);

  // ---- the audio mark: starts now (decodes and marks the first 95 s to see that the track is usable) ----
  let marker = null, audioNote = "NOT MARKED: the lecture has no audio track";
  if (audio && !p.audio) audioNote = "NOT MARKED: switched off (audio: false)";
  if (audio && p.audio) {
    marker = new AudioMarker({ source, audio, pool, signs: slotSigns(makePayload(fp), p.key), depth: p.audioDepth, bitrate: p.audioBitrate, movie: info, log, onBlock: p.onAudioBlock });
    const ready = await marker.ready;
    if (ready.ok) {
      log(`audio mark on: ${p.audioDepth} dB, ${marker.rate} Hz ${marker.channels === 1 ? "mono" : "stereo"}, ${marker.nBlocks} pieces of 95 s, AAC ${p.audioBitrate} kbit/s`);
    } else {
      audioNote = `NOT MARKED: ${ready.reason}`;
      marker = null;
    }
  }
  if (!marker) log(`audio mark: ${audioNote}. THIS DOWNLOAD CARRIES NO WATERMARK (video and audio are copied as they are).`);

  let seq = 1, audioCursor = 0, written = 0;
  const tStart = Date.now();
  // the marked audio as a track: packet n has dts n * 1024 (see lib/audio_pipeline.js)
  const outAudio = marker ? { ...marker.track, n: marker.nPackets, dts: Float64Array.from({ length: marker.nPackets }, (_, n) => n * 1024), cts: new Int32Array(marker.nPackets) } : audio;
  {
    const tracks = [{ ...video, sampleEntries: [video.sampleEntry] }];
    if (marker) tracks.push(marker.track);
    else if (audio) tracks.push({ ...audio, sampleEntries: [audio.sampleEntry] });
    const init = buildInit({ timescale: info.timescale, duration: info.duration, tracks });
    await write(init); written += init.length;
  }

  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i];
    const ar = audio ? audioRange(video, outAudio, piece, audioCursor) : null;
    if (audio) audioCursor = ar.to;

    {
      const vbytes = await readSamples(source, video, piece.from, piece.to);
      const frag = buildFragment(seq++, video, piece.from, piece.to, vbytes, 1);
      await write(frag); written += frag.length;
    }
    if (marker && ar.to > ar.from) {
      const { sizes, data } = await marker.range(ar.from, ar.to);
      const count = ar.to - ar.from;
      const t = { id: outAudio.id, dts: outAudio.dts.subarray(ar.from, ar.to), cts: new Int32Array(count), size: sizes, sync: new Uint8Array(count).fill(1), n: count, lastDelta: 1024 };
      const frag = buildFragment(seq++, t, 0, count, data, 1);
      await write(frag); written += frag.length;
    } else if (audio && ar.to > ar.from) {
      const abytes = await readSamples(source, audio, ar.from, ar.to);
      const frag = buildFragment(seq++, audio, ar.from, ar.to, abytes, 1);
      await write(frag); written += frag.length;
    }
    onProgress((i + 1) / pieces.length, `piece ${i + 1}/${pieces.length}`);
  }
  const seconds = (Date.now() - tStart) / 1000;
  if (marker) {
    const a = marker.stats;
    audioNote = `marked, ${p.audioDepth} dB, whole lecture (${a.pieces} pieces, ${a.joins} joins: ${a.joins - a.moved - a.unmatched} at the boundary, ${a.moved} moved, ${a.unmatched} without matching windows)`;
    log(`audio: decode ${(a.decodeMs / 1000).toFixed(0)} s, mark ${(a.markMs / 1000).toFixed(0)} s, encode ${(a.encodeMs / 1000).toFixed(0)} s (summed over workers)`);
  }
  const summary = `audio mark: ${audioNote}`;
  log(`done: ${pieces.length} video pieces copied, ${summary}, ${(written / 1048576).toFixed(0)} MB, ${seconds.toFixed(0)} s (${pool.size} worker(s))`);
  return { pieces: pieces.length, summary, bytes: written, seconds, workers: pool.size, width: W, height: H, durationSec,
           audio: marker ? { marked: true, ...marker.stats } : { marked: false, note: audioNote } };
}
