// -----
// The watermark pipeline over a source MP4 (podcast download or the phase-3 HLS remux):
//
//   1. read the moov (front or back of the file) -> sample tables
//   2. cut the video at keyframes into ~chunkSeconds pieces
//   3. AUDIO MARK (the main one, on by default): the AAC track is decoded, watermarked and
//      encoded again in 95 s pieces on the worker pool (lib/audio_pipeline.js); the video is
//      copied: JS writes moof+mdat straight from the source bytes.
//   4. VIDEO MARK (off by default, `video: true`): every everyNth piece is "marked":
//      JS builds a 0-based video-only fMP4 piece -> ffmpeg samples a few gray frames (masking)
//      -> overlay -> ffmpeg re-encodes with grainmerge -> fragments are rebased into the
//      source timeline.
//   5. output = init (source video entry #1, [encoder entry #2,] audio entry) + fragments in order
//
// Runs in the extension (offscreen document, ffmpeg.wasm Runner, OPFS file) and in Node for the
// tests (same wasm core, file on disk). `ff` must provide async writeFile/readFile/deleteFile/exec.
// -----
import { parseMoov, buildInit, buildFragment, rewriteMoofs, readMoof, videoSampleEntries, moovBox, listBoxes, concat, sampleDuration } from "./mp4.js";
import { makeWatermarkImage, overlayToYuv420 } from "./embedder.js";
import { strengthMap } from "./masking.js";
import { AudioMarker, readSamples } from "./audio_pipeline.js";
import { slotSigns } from "./audiomark.js";
import { makePayload } from "./payload.js";

// VIDEO MARK (when on). Every everyNth piece is a candidate: its mode is measured (lib/masking.js) and it is re-encoded
// with the mark only in camera mode with textured tiles. Composite pieces (screen share + inset)
// are copied unmarked: the eye test showed grain in the small, smoothed inset even at alpha 10, and
// the slides cannot hide a mark at all. That is why the audio mark is the main one.
// minTiles: a camera piece with fewer textured tiles than this does not read on its own (measured:
// 7-12 % of tiles -> the detector's 8 s window fails, 17 % and up reads), so it is copied instead of
// paying an encode for a mark nobody can recover.
export const DEFAULTS = { key: 1234, audio: true, audioDepth: 1.0, audioBitrate: 128, video: false, videoFallback: true,
                          alpha: 30, floor: 0.0, ref: 4.0, everyNth: 6, chunkSeconds: 10, preset: "ultrafast", crf: 18, minTiles: 0.15 };

/** seconds -> m:ss or h:mm:ss */
export function fmtTime(sec) {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return (h ? `${h}:${String(m).padStart(2, "0")}` : String(m)) + ":" + String(s).padStart(2, "0");
}

/**
 * Candidate pieces in order -> the stretches of the lecture that carry a mark and those that don't.
 * A stretch runs from a candidate's start to the start of the next candidate with the other status.
 * cands: [{ time, marked }], total: lecture length in seconds. Returns { marked: [[a,b]], unmarked: [[a,b]] }.
 */
export function stretches(cands, total) {
  const out = { marked: [], unmarked: [] };
  for (let i = 0; i < cands.length; i++) {
    const status = cands[i].marked;
    const start = i === 0 ? 0 : cands[i].time;
    let j = i;
    while (j + 1 < cands.length && cands[j + 1].marked === status) j++;
    const end = j + 1 < cands.length ? cands[j + 1].time : total;
    out[status ? "marked" : "unmarked"].push([start, end]);
    i = j;
  }
  return out;
}
const fmtRanges = (r) => r.map(([a, b]) => `${fmtTime(a)}-${fmtTime(b)}`).join(", ");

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
 * One candidate piece on one ffmpeg instance: mask -> (camera mode with texture) overlay -> x264
 * with grainmerge. Returns { out, mode, tiles }: out = the fMP4 bytes ffmpeg produced (0-based
 * timeline, its own moov), or null when the piece gets no mark (composite mode, or nothing
 * textured) - the caller then copies the source bytes, so the piece is untouched.
 */
async function encodePiece(ff, { source, video, piece, pieceInit, W, H, fp, p, reorderDelay }) {
  const vbytes = await readSamples(source, video, piece.from, piece.to);
  // a) the piece as a 0-based standalone fMP4 for ffmpeg
  const rebased = { ...video, dts: video.dts.map((d) => d - video.dts[piece.from]) };
  const input = concat([pieceInit, buildFragment(1, rebased, piece.from, piece.to, vbytes, 1)]);
  await ff.writeFile("piece.mp4", input);
  // b) masking: one gray frame per second of the piece (the temporal rule needs a handful)
  await ff.exec(["-loglevel", "error", "-i", "piece.mp4", "-vf", "fps=1,format=gray", "-f", "rawvideo", "-pix_fmt", "gray", "gray.raw"]);
  const gray = await ff.readFile("gray.raw");
  await ff.deleteFile("gray.raw");
  const frames = [];
  for (let f = 0; f + W * H <= gray.length; f += W * H) frames.push(gray.subarray(f, f + W * H));
  if (frames.length < 3) { await ff.deleteFile("piece.mp4"); return { out: null, mode: "short", tiles: 0 }; }   // a 1-2 s tail: nothing to judge
  const { strength, mode } = strengthMap(frames, W, H, { floor: p.floor, ref: p.ref });
  let n = 0;
  for (const v of strength) if (v > 0) n++;
  const tiles = n / strength.length;
  if (mode === "composite" || tiles < p.minTiles) { await ff.deleteFile("piece.mp4"); return { out: null, mode, tiles }; }
  // c) overlay
  const wm = makeWatermarkImage(W, H, fp, p.key, p.alpha, strength);
  await ff.writeFile("wm.yuv", overlayToYuv420(wm, W, H));
  // d) re-encode with the overlay blended in (same grainmerge trick as core/partial_video.py)
  await ff.exec(["-loglevel", "error", "-i", "piece.mp4",
                 "-stream_loop", "-1", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", `${W}x${H}`, "-i", "wm.yuv",
                 "-filter_complex", "[0:v]format=yuv420p[v];[v][1:v]blend=all_mode=grainmerge:shortest=1[out]",
                 "-map", "[out]", "-an", ...x264Args(p, reorderDelay, video.timescale), "out.mp4"]);
  const out = await ff.readFile("out.mp4");
  for (const f of ["piece.mp4", "wm.yuv", "out.mp4"]) await ff.deleteFile(f);
  return { out, mode, tiles };
}

/** The encoder settings every marked piece uses; the SPS/PPS they produce depend only on these and the source. */
function x264Args(p, reorderDelay, timescale) {
  return ["-c:v", "libx264", "-preset", p.preset, "-crf", String(p.crf), "-profile:v", "main",
          "-bf", String(reorderDelay),
          "-x264-params", (reorderDelay === 2 ? "b-pyramid=normal" : "b-pyramid=none") + `:rc-lookahead=0:sync-lookahead=0:scenecut=0:sps-id=${p.spsId}`,
          "-bsf:v", "dump_extra=freq=keyframe", "-video_track_timescale", String(timescale),
          "-movflags", "frag_keyframe+empty_moov+default_base_moof+negative_cts_offsets", "-f", "mp4"];
}

/**
 * The encoder's sample entry (avc1 with its SPS/PPS) is needed in the init segment, which is
 * written before any piece - and a lecture may never have a marked piece (all screen share).
 * x264's SPS/PPS depend only on the settings and the source geometry, so a 2-frame encode of the
 * first piece yields the same entry as the real pieces (asserted when the first one arrives).
 */
async function probeEncoderEntry(ff, { source, video, pieceInit, p, reorderDelay }, piece) {
  const vbytes = await readSamples(source, video, piece.from, piece.to);
  const rebased = { ...video, dts: video.dts.map((d) => d - video.dts[piece.from]) };
  await ff.writeFile("probe.mp4", concat([pieceInit, buildFragment(1, rebased, piece.from, piece.to, vbytes, 1)]));
  await ff.exec(["-loglevel", "error", "-i", "probe.mp4", "-frames:v", "2", "-an", "-pix_fmt", "yuv420p", ...x264Args(p, reorderDelay, video.timescale), "probe_out.mp4"]);
  const out = await ff.readFile("probe_out.mp4");
  for (const f of ["probe.mp4", "probe_out.mp4"]) await ff.deleteFile(f);
  const outMoov = parseMoov(moovBox(out));
  if (outMoov.tracks[0].timescale !== video.timescale) throw new Error(`encoder timescale ${outMoov.tracks[0].timescale} != source ${video.timescale}`);
  return videoSampleEntries(moovBox(out))[0];
}

const sameBytes = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

/** Unsigned Exp-Golomb reader over a NAL payload (emulation-prevention bytes removed first). */
function ueReader(bytes) {
  const rbsp = [];
  for (let i = 0, z = 0; i < bytes.length; i++) {
    if (z >= 2 && bytes[i] === 3) { z = 0; continue; }
    rbsp.push(bytes[i]); z = bytes[i] === 0 ? z + 1 : 0;
  }
  let pos = 0;
  const bit = () => (rbsp[pos >> 3] >> (7 - (pos++ & 7))) & 1;
  return { skip: (n) => { pos += n; }, ue: () => { let z = 0; while (!bit()) z++; let v = 1; for (let i = 0; i < z; i++) v = (v << 1) | bit(); return v - 1; } };
}

/**
 * The SPS and PPS ids a sample entry's avcC uses. Source frames and re-encoded frames are mixed
 * in one track, and decoders keep parameter sets by id: the encoder's in-band SPS/PPS (dump_extra)
 * must not overwrite the source's, or the copied pieces decode with the wrong settings (a High
 * profile source decodes as garbage with a Main PPS). So the encoder gets an id the source does
 * not use (x264 sps-id, which sets both ids).
 */
export function parameterSetIds(sampleEntry) {
  const ids = { sps: [], pps: [] };
  const avcc = listBoxes(sampleEntry, 86, sampleEntry.length).find((b) => b.type === "avcC");
  if (!avcc) return ids;
  let p = avcc.start + 8 + 5;
  const dv = dvOf(sampleEntry);
  const nSps = sampleEntry[p++] & 0x1f;
  for (let i = 0; i < nSps; i++) {
    const len = dv.getUint16(p, false); p += 2;
    const r = ueReader(sampleEntry.subarray(p + 4, p + len));          // after nal header, profile, constraints, level
    ids.sps.push(r.ue()); p += len;
  }
  const nPps = sampleEntry[p++];
  for (let i = 0; i < nPps; i++) {
    const len = dv.getUint16(p, false); p += 2;
    const r = ueReader(sampleEntry.subarray(p + 1, p + len));
    ids.pps.push(r.ue()); p += len;
  }
  return ids;
}
const dvOf = (u8) => new DataView(u8.buffer, u8.byteOffset, u8.byteLength);

/**
 * Run the whole thing. Calls write(bytes) in file order. Returns stats.
 * @param {object} o  { source, ff | ffs: [...], fp, onProgress(frac, stage), write(bytes), ...DEFAULTS overrides, log(line) }
 * With several ffmpeg instances (one worker each in Chrome) the marked pieces are encoded in
 * parallel, up to pool-size pieces ahead of the write position; copied pieces stream in between.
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
  if (!W || !H) throw new Error("could not read the video size from the MP4");
  const pieces = planPieces(video, p.chunkSeconds);
  const durationSec = (video.dts[video.n - 1] + sampleDuration(video, video.n - 1) - video.dts[0]) / video.timescale;
  log(`source: ${W}x${H}, ${video.n} frames, ${durationSec.toFixed(1)} s, video timescale ${video.timescale}, audio ${audio ? `${audio.n} frames @ ${audio.timescale}` : "none"}`);
  log(`${pieces.length} video pieces of ~${p.chunkSeconds} s, ${pool.size} ffmpeg worker(s)`);

  // ---- the audio mark: starts now (decodes and marks the first 95 s to see that the track is usable) ----
  let marker = null, audioNote = "no audio track";
  if (audio && !p.audio) audioNote = "off (audio copied)";
  if (audio && p.audio) {
    marker = new AudioMarker({ source, audio, pool, signs: slotSigns(makePayload(fp), p.key), depth: p.audioDepth, bitrate: p.audioBitrate, movie: info, log, onBlock: p.onAudioBlock });
    const ready = await marker.ready;
    if (ready.ok) {
      log(`audio mark on: ${p.audioDepth} dB, ${marker.rate} Hz ${marker.channels === 1 ? "mono" : "stereo"}, ${marker.nBlocks} pieces of 95 s, AAC ${p.audioBitrate} kbit/s`);
    } else {
      audioNote = `NOT MARKED, copied (${ready.reason})`;
      log(`audio mark: ${audioNote}`);
      marker = null;
    }
  }
  // The video mark: when asked for, or (videoFallback) when the audio could not be marked, so that
  // no download leaves without any mark while the video one can still be made.
  const useVideo = p.video || (p.videoFallback && !marker);
  log("video mark " + (useVideo ? `on${p.video ? "" : " (fallback: the audio carries no mark)"}: 1 piece in ${p.everyNth} (alpha ${p.alpha}, floor ${p.floor}, ${p.preset} crf ${p.crf}; composite-mode pieces are copied unmarked)` : "off (video copied)"));

  // the 0-based video-only init that ffmpeg gets for marked pieces
  const pieceInit = buildInit({ timescale: video.timescale, duration: 0, tracks: [{ ...video, sampleEntries: [video.sampleEntry], elst: null, duration: 0 }] });
  // Re-encoded pieces must keep the source's frame reorder delay (num_reorder_frames): when it
  // changes at an SPS switch, decoders resize their reorder buffer and drop frames there.
  // delay = (pts - dts) of the first sample in frames; x264 gives 0 / 1 / 2 (B-pyramid) for -bf 0 / 1 / 2.
  const frameDur = sampleDuration(video, 0) || 1;
  const reorderDelay = Math.min(2, Math.max(0, Math.round(video.cts[0] / frameDur)));
  if (useVideo) log(`source reorder delay ${reorderDelay} frame(s) -> x264 -bf ${reorderDelay}`);
  const used = parameterSetIds(video.sampleEntry);
  let spsId = 1;
  while (used.sps.includes(spsId) || used.pps.includes(spsId)) spsId++;
  if (spsId > 31) throw new Error("no free SPS id for the encoder");
  p.spsId = spsId;
  if (useVideo) log(`source parameter sets: SPS id ${used.sps.join(",") || "?"}, PPS id ${used.pps.join(",") || "?"} -> encoder uses id ${spsId}`);

  // A piece can only be re-encoded when the encoder's frames fit the source's time slots exactly:
  // uniform frame spacing inside the piece and a keyframe whose composition offset covers the
  // encoder's reorder delay. Otherwise (a timestamp gap, e.g. a recording pause) the piece is
  // copied and the candidate moves to the next piece.
  const encodable = (j) => {
    const { from, to } = pieces[j];
    if (video.cts[from] < reorderDelay * frameDur) return false;
    for (let s = from; s + 1 < to; s++) if (video.dts[s + 1] - video.dts[s] !== frameDur) return false;
    return true;
  };
  const candidates = new Set();
  let skipped = 0;
  for (let j = 0, due = false; useVideo && j < pieces.length; j++) {
    if (j % p.everyNth === 0) due = true;
    if (!due) continue;
    if (encodable(j)) { candidates.add(j); due = false; }
    else { skipped++; log(`piece ${j + 1}/${pieces.length}: irregular frame timing, cannot be re-encoded; the check moves to the next piece`); }
  }
  const isMarked = (i) => candidates.has(i);
  const ctx = { source, video, pieceInit, W, H, fp, p, reorderDelay };
  const pending = new Map();                                // piece index -> promise of encoded bytes
  let scheduledUpTo = -1;
  const scheduleAhead = (from) => {                          // keep `pool.size` marked pieces in flight
    let inFlight = pending.size;
    for (let j = Math.max(from, scheduledUpTo + 1); j < pieces.length && inFlight < pool.size; j++) {
      scheduledUpTo = j;
      if (isMarked(j)) { pending.set(j, pool.run((ff) => encodePiece(ff, { ...ctx, piece: pieces[j] }))); inFlight++; }
    }
  };

  let seq = 1, audioCursor = 0, written = 0, marked = 0;
  const tStart = Date.now();
  // init first: source video entry #1, encoder entry #2 (from the probe, video mark only), audio entry
  const encoderEntry = useVideo ? await pool.run((ff) => probeEncoderEntry(ff, ctx, pieces[0])) : null;
  // the marked audio as a track: packet n has dts n * 1024 (see lib/audio_pipeline.js)
  const outAudio = marker ? { ...marker.track, n: marker.nPackets, dts: Float64Array.from({ length: marker.nPackets }, (_, n) => n * 1024), cts: new Int32Array(marker.nPackets) } : audio;
  {
    const tracks = [{ ...video, sampleEntries: encoderEntry ? [video.sampleEntry, encoderEntry] : [video.sampleEntry] }];
    if (marker) tracks.push(marker.track);
    else if (audio) tracks.push({ ...audio, sampleEntries: [audio.sampleEntry] });
    const init = buildInit({ timescale: info.timescale, duration: info.duration, tracks });
    await write(init); written += init.length;
  }
  let entryChecked = false;
  let encodeWall = 0;
  const modes = { camera: 0, composite: 0, short: 0 };
  const cands = [];                                         // per candidate: { time, mode, marked, tiles }
  let markedTiles = 0;
  const pieceTime = (i) => (video.dts[pieces[i].from] - video.dts[0]) / video.timescale;

  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i];
    scheduleAhead(i);
    const ar = audio ? audioRange(video, outAudio, piece, audioCursor) : null;
    if (audio) audioCursor = ar.to;

    let out = null;
    if (isMarked(i)) {
      const t0 = Date.now();
      const r = await pending.get(i);
      pending.delete(i);
      encodeWall += (Date.now() - t0) / 1000;
      scheduleAhead(i + 1);
      out = r.out;
      modes[r.mode]++;
      cands.push({ time: pieceTime(i), mode: r.mode, marked: !!out, tiles: r.tiles });
      if (out) { marked++; markedTiles += r.tiles; }
      log(`piece ${i + 1}/${pieces.length} @ ${fmtTime(pieceTime(i))}: ` + (r.mode === "short" ? "too short to judge, copied, no mark" : `${r.mode} mode, ` +
          (out ? `marked (${(100 * r.tiles).toFixed(0)}% of tiles)` : r.mode === "composite" ? "copied, no mark (screen share)" : `copied, no mark (too little texture: ${(100 * r.tiles).toFixed(0)}% of tiles < ${(100 * p.minTiles).toFixed(0)}%)`)));
    }
    if (out) {
      // e) the encoder's sample entry must be the one the init already carries (entry #2)
      if (!entryChecked) {
        entryChecked = true;
        if (!sameBytes(videoSampleEntries(moovBox(out))[0], encoderEntry)) throw new Error("encoder SPS/PPS differ from the probe's: the init segment would be wrong");
      }
      // f) move the fragments into the source timeline: the encoder's frames take the source
      //    piece's dts slots; pts are shifted so the first output pts equals the keyframe's pts
      const firstMoof = listBoxes(out).find((b) => b.type === "moof");
      const m = readMoof(out.subarray(firstMoof.start, firstMoof.end));
      const wantPts = video.dts[piece.from] + video.cts[piece.from];
      const ptsDelta = wantPts - (m.tfdt + m.samples[0].cts);
      const vf = rewriteMoofs(out, { seq, sdi: 2, ptsDelta, dtsSlots: video.dts.subarray(piece.from, piece.to), trackId: video.id });
      seq = vf.nextSeq;
      await write(vf.bytes); written += vf.bytes.length;
    } else {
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
    onProgress((i + 1) / pieces.length, `piece ${i + 1}/${pieces.length}${out ? " (watermarked)" : ""}`);
  }
  const seconds = (Date.now() - tStart) / 1000;
  const st = stretches(cands, durationSec);
  const markedSec = st.marked.reduce((a, [x, y]) => a + (y - x), 0);
  // One line for IT: which stretches of the lecture a leak can be traced from.
  const flat = modes.camera - marked;
  if (marker) {
    const a = marker.stats;
    audioNote = `marked, ${p.audioDepth} dB, whole lecture (${a.pieces} pieces, ${a.joins} joins: ${a.joins - a.moved - a.unmatched} at the boundary, ${a.moved} moved, ${a.unmatched} without matching windows)`;
    log(`audio: ${audioNote}; decode ${(a.decodeMs / 1000).toFixed(0)} s, mark ${(a.markMs / 1000).toFixed(0)} s, encode ${(a.encodeMs / 1000).toFixed(0)} s (summed over workers)`);
  }
  const videoSummary = !useVideo ? "video mark: off" : `video mark: ${marked} of ${cands.length} checked pieces carry a mark (${modes.camera} camera mode${flat ? ` of which ${flat} too flat` : ""}, ${modes.composite} composite mode = no mark${modes.short ? `, ${modes.short} too short` : ""}${skipped ? `, ${skipped} skipped for irregular timing` : ""})` +
    `; traceable ${fmtTime(markedSec)} of ${fmtTime(durationSec)}` +
    (st.marked.length ? `: ${fmtRanges(st.marked)}` : "") + (st.unmarked.length ? `; unmarked: ${fmtRanges(st.unmarked)}` : "");
  const summary = `audio mark: ${audioNote}; ${videoSummary}`;
  log(`done: ${pieces.length} pieces, ${summary}${useVideo ? `, avg ${(100 * markedTiles / Math.max(1, marked)).toFixed(1)}% of tiles` : ""}, ${(written / 1048576).toFixed(0)} MB, ${seconds.toFixed(0)} s (${pool.size} worker(s))`);
  return { pieces: pieces.length, candidates: cands.length, skipped, marked, modes, stretches: st, summary, bytes: written, seconds, encodeSeconds: encodeWall, workers: pool.size, width: W, height: H, durationSec,
           audio: marker ? { marked: true, ...marker.stats } : { marked: false, note: audioNote } };
}
