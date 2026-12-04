// -----
// The audio half of the pipeline: decode the lecture's AAC track, watermark it (lib/audiomark.js)
// and encode it again, in pieces, on the ffmpeg.wasm worker pool. The video is not touched.
//
// Timelines (all in samples per channel):
//   R   the source decoded frame by frame: AAC frame j gives R[1024j .. 1024j+1024)
//   Rm  R with the watermark; embedBlock(b) gives Rm[b*BLOCK-512 .. (b+1)*BLOCK-512)
//   D   what gets encoded: 512 zeros, then Rm.  D[n] = Rm[n-512]
//       The half-frame shift matters: encoding again on the source's own AAC frame grid makes the
//       encoder fall back onto the old quantised values and erases about half of the mark.
//   output packet n  decodes (after packet n-1) to D[(n-1)*1024 .. n*1024); packet 0 is the
//       encoder's priming packet. The edit list skips 1024 (priming) + 512 (shift) samples more
//       than the source's did, so sound and picture stay exactly as they were.
//
// Pieces: one block = BLOCK samples = 4096 AAC frames = 95 s. A lecture's PCM (2.5 GB for 2 h)
// never exists in one place: per piece ~17 MB is decoded, marked and encoded.
//   decode  source frames 4096b-2 .. 4096(b+1) as a small fMP4 (one frame of pre-roll makes the
//           decoder's output identical to decoding the whole track at once)
//   encode  D of the piece plus 12 frames before and 6 after, taken from the neighbours' marked
//           samples, so the encoder sees exactly the signal the neighbouring encodes saw.
//   join    AAC frames overlap by half; two frames from different encodes fit together without a
//           click when they used the same window. Both pieces encode the frames around a
//           boundary, so the join is placed on a frame where their window sequence and shape
//           agree (normally the boundary itself), and counted in the stats.
// -----
import { buildInit, buildFragment, aacSampleEntry, shiftedElst, concat } from "./mp4.js";
import { embedBlock, blockCount, BLOCK, HOP } from "./audiomark.js";

const FRAME = 1024, PER_BLOCK = BLOCK / FRAME;
const LEAD = 12, TAIL = 6;            // extra frames encoded before / after a piece
const WARM = 4, COOL = 2;             // of those, the first / last ones are not used for a join
const RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

export async function readSamples(source, t, from, to) {
  if (to <= from) return new Uint8Array(0);
  let lo = Infinity, hi = 0;
  for (let s = from; s < to; s++) { lo = Math.min(lo, t.offset[s]); hi = Math.max(hi, t.offset[s] + t.size[s]); }
  const span = await source.slice(lo, hi);
  const parts = [];
  for (let s = from; s < to; s++) parts.push(span.subarray(t.offset[s] - lo, t.offset[s] - lo + t.size[s]));
  return concat(parts);
}

/** Split an ADTS stream into raw AAC frames. */
function splitAdts(a) {
  const out = [];
  let pos = 0;
  while (pos + 7 <= a.length) {
    if (a[pos] !== 0xff || (a[pos + 1] & 0xf0) !== 0xf0) throw new Error("audio encoder output is not ADTS");
    const header = a[pos + 1] & 1 ? 7 : 9;
    const len = ((a[pos + 3] & 3) << 11) | (a[pos + 4] << 3) | (a[pos + 5] >> 5);
    if (len < header || pos + len > a.length) throw new Error("broken ADTS frame");
    out.push(a.subarray(pos + header, pos + len));
    pos += len;
  }
  return out;
}

/**
 * Window sequence and shape of a raw AAC-LC frame's first channel element, as one small number
 * (-1 if the frame starts with something this does not know). Two frames with the same value
 * overlap-add correctly with each other's neighbours.
 */
export function windowSignature(frame) {
  let pos = 0;
  const bits = (n) => { let v = 0; for (let i = 0; i < n; i++, pos++) v = (v << 1) | ((frame[pos >> 3] >> (7 - (pos & 7))) & 1); return v; };
  for (let guard = 0; guard < 4; guard++) {
    const id = bits(3);
    if (id === 6) {                                    // fill element (the encoder's name tag)
      let count = bits(4);
      if (count === 15) count += bits(8) - 1;
      pos += 8 * count;
      continue;
    }
    if (id !== 0 && id !== 1) return -1;
    bits(4);                                           // instance tag
    let common = 0;
    if (id === 1) { common = bits(1); if (!common) bits(8); } else bits(8);   // (global gain comes first when there is no common window)
    bits(1);                                           // reserved
    return (bits(2) << 2) | (bits(1) << 1) | common;
  }
  return -1;
}

export class AudioMarker {
  /** audio: the parsed source track. pool: { size, run(fn(ff)) }. signs: slotSigns(payload, key). */
  constructor({ source, audio, pool, signs, depth, bitrate = 128, movie, log = () => {}, onBlock = null }) {
    Object.assign(this, { source, audio, pool, signs, depth, bitrate, movie, log, onBlock });   // onBlock(b, samples, channels): tests only
    this.total = audio.n * FRAME;                      // samples of R
    this.dLength = this.total + HOP;                   // samples of D
    this.nBlocks = blockCount(this.total);
    this.lastPacket = Math.ceil(this.dLength / FRAME);
    this.nPackets = this.lastPacket + 1;
    this.blocks = new Map();                           // b -> promise of { full, head, tail }
    this.encodes = new Map();                          // b -> promise of { first, packets, sigs }
    this.joins = new Map();                            // b -> last packet that piece b supplies
    this.released = 0;                                 // pieces below this are written and forgotten
    this.stats = { pieces: this.nBlocks, joins: 0, moved: 0, unmatched: 0, decodeMs: 0, markMs: 0, encodeMs: 0 };
    this.ready = this._probe();
  }

  /** Decodes and marks the first block; says whether this track can be watermarked at all. */
  async _probe() {
    const a = this.audio;
    try {
      if (a.n < 2) throw new Error("the audio track is empty");
      for (let s = 0; s + 1 < a.n; s++) if (a.dts[s + 1] - a.dts[s] !== FRAME) throw new Error("audio frames are not 1024 samples apart (gap or unusual AAC)");
      await this._block(0);
      if (!RATES.includes(this.rate) || this.rate !== a.timescale) throw new Error(`unexpected audio sample rate ${this.rate} (track timescale ${a.timescale})`);
      this.sampleEntry = aacSampleEntry({ rate: this.rate, channels: this.channels, rateIndex: RATES.indexOf(this.rate), bitrate: this.bitrate * 1000 });
      // dts of packet n = n * 1024; the edit list hides the priming packet and the half-frame shift
      this.track = { id: a.id, handler: "soun", timescale: this.rate, duration: this.nPackets * FRAME, width: 0, height: 0,
                     sampleEntries: [this.sampleEntry], elst: shiftedElst(a.elst, FRAME + HOP, this.movie.duration) };
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: String(e && e.message || e) };
    }
  }

  _block(b) {
    if (!this.blocks.has(b)) this.blocks.set(b, this._makeBlock(b));
    return this.blocks.get(b);
  }

  async _makeBlock(b) {
    const a = this.audio;
    const f0 = Math.max(0, b * PER_BLOCK - 2), f1 = Math.min(a.n, (b + 1) * PER_BLOCK);
    const bytes = await readSamples(this.source, a, f0, f1);
    const init = buildInit({ timescale: a.timescale, duration: 0, tracks: [{ ...a, sampleEntries: [a.sampleEntry], elst: null, duration: 0 }] });
    const rebased = { ...a, dts: a.dts.map((d) => d - a.dts[f0]) };
    const input = concat([init, buildFragment(1, rebased, f0, f1, bytes, 1)]);
    const raw = await this.pool.run(async (ff) => {
      const t0 = Date.now();
      await ff.writeFile("a_in.mp4", input);
      const logs = await ff.exec(["-i", "a_in.mp4", "-vn", "-c:a", "pcm_s16le", "-f", "s16le", "a.pcm"]);
      if (b === 0) {
        const m = logs.join("\n").match(/Stream #0:0.*Audio: (\w+)(?: \(([^)]*)\))?.*?, (\d+) Hz, (mono|stereo)/);
        if (!m) throw new Error("could not read the audio format (only mono / stereo AAC is supported)");
        if (m[1] !== "aac" || m[2] !== "LC") throw new Error(`audio is ${m[1]} ${m[2] || ""}, only AAC-LC is supported`);
        this.rate = Number(m[3]);
        this.channels = m[4] === "mono" ? 1 : 2;
      }
      const out = await ff.readFile("a.pcm");
      await ff.deleteFile("a_in.mp4");
      await ff.deleteFile("a.pcm");
      this.stats.decodeMs += Date.now() - t0;
      return out;
    });
    const ch = this.channels;
    if (raw.length !== (f1 - f0) * FRAME * ch * 2) throw new Error(`audio decoder gave ${raw.length} bytes for ${f1 - f0} frames`);
    const all = new Int16Array(raw.buffer, raw.byteOffset, raw.length / 2);
    const start = Math.max(0, b * BLOCK - HOP);                       // first sample of R this block needs
    const t1 = Date.now();
    const full = embedBlock(all.subarray((start - f0 * FRAME) * ch), ch, b, this.signs, this.depth);
    this.stats.markMs += Date.now() - t1;
    if (this.onBlock) this.onBlock(b, full, ch);
    return { full, head: full.slice(0, TAIL * FRAME * ch), tail: full.slice(Math.max(0, full.length - LEAD * FRAME * ch)) };
  }

  _encode(b) {
    if (!this.encodes.has(b)) this.encodes.set(b, this._makeEncode(b));
    return this.encodes.get(b);
  }

  async _makeEncode(b) {
    const before = b > 0 ? this._block(b - 1) : null, after = b + 1 < this.nBlocks ? this._block(b + 1) : null;
    const own = await this._block(b);
    const ch = this.channels;
    const parts = [];
    if (before) parts.push((await before).tail);
    else parts.push(new Int16Array(HOP * ch));                        // D starts with half a frame of silence
    if (!own.full) throw new Error("audio block was released too early");
    parts.push(own.full);
    if (after) parts.push((await after).head);
    const pcm = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
    let pos = 0;
    for (const p of parts) { pcm.set(p, pos); pos += p.length; }
    const first = b > 0 ? b * PER_BLOCK - (await before).tail.length / (FRAME * ch) : 0;   // D position of the input / 1024
    const adts = await this.pool.run(async (ff) => {
      const t0 = Date.now();
      await ff.writeFile("a.pcm", new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
      await ff.exec(["-loglevel", "error", "-f", "s16le", "-ar", String(this.rate), "-ac", String(ch), "-i", "a.pcm",
                     "-c:a", "aac", "-b:a", `${this.bitrate}k`, "-f", "adts", "a.aac"]);
      const out = await ff.readFile("a.aac");
      await ff.deleteFile("a.pcm");
      await ff.deleteFile("a.aac");
      this.stats.encodeMs += Date.now() - t0;
      return out;
    });
    own.full = null;                                                  // neighbours only need head and tail
    const packets = splitAdts(adts);                                  // packets[k] = output packet first + k
    if (packets.length < Math.ceil(pcm.length / (FRAME * ch)) + 1) throw new Error("audio encoder produced too few frames");
    return { first, packets, sigs: packets.map(windowSignature) };
  }

  /** The last packet piece b supplies (piece b+1 supplies the next one). */
  async _join(b) {
    if (b < 0) return -1;
    if (b >= this.nBlocks - 1) return this.lastPacket;
    if (this.joins.has(b)) return this.joins.get(b);
    const A = await this._encode(b), B = await this._encode(b + 1);
    if (this.joins.has(b)) return this.joins.get(b);
    const n0 = (b + 1) * PER_BLOCK;
    const usable = (j) => j - A.first <= A.packets.length - 1 - COOL && j - B.first >= WARM && j + 1 - B.first < B.packets.length;
    let pick = null;
    for (let d = 0; d <= Math.max(LEAD, TAIL) && pick === null; d++) {
      for (const j of d ? [n0 - d, n0 + d] : [n0]) {
        if (usable(j) && A.sigs[j - A.first] >= 0 && A.sigs[j - A.first] === B.sigs[j - B.first]) { pick = j; break; }
      }
    }
    this.stats.joins++;
    if (pick === null) { pick = n0; this.stats.unmatched++; this.log(`audio join after piece ${b + 1}: no frame with matching windows, joined at the boundary`); }
    else if (pick !== n0) { this.stats.moved++; this.log(`audio join after piece ${b + 1}: moved ${pick - n0} frame(s) to matching windows`); }
    this.joins.set(b, pick);
    return pick;
  }

  /** Start work on pieces up to `to` (they run as pool workers become free). */
  _prefetch(to) {
    for (let b = this.released; b <= Math.min(to, this.nBlocks - 1); b++) if (!this.encodes.has(b)) this._encode(b).catch(() => {});
  }

  /** Output packets [na, nb) -> { sizes: Uint32Array, data: Uint8Array }. Call in increasing order. */
  async range(na, nb) {
    const pieceOf = (n) => Math.min(this.nBlocks - 1, Math.max(0, Math.floor((n - 1) / PER_BLOCK)));
    const b0 = pieceOf(na), b1 = pieceOf(Math.max(na, nb - 1));
    this._prefetch(b1 + 1 + this.pool.size);
    const sizes = new Uint32Array(Math.max(0, nb - na)), chunks = [];
    for (let b = Math.max(0, b0 - 1); b <= Math.min(this.nBlocks - 1, b1 + 1); b++) {
      const lo = (await this._join(b - 1)) + 1;                              // piece b supplies packets lo..hi
      if (lo >= nb) break;
      const hi = await this._join(b);
      if (hi < na) continue;
      const E = await this._encode(b);
      for (let n = Math.max(lo, na); n <= Math.min(hi, nb - 1); n++) {
        const p = E.packets[n - E.first];
        if (!p) throw new Error(`audio packet ${n} is missing from piece ${b + 1}`);
        sizes[n - na] = p.length;
        chunks.push(p);
      }
    }
    for (; this.released < b0 - 2; this.released++) { this.encodes.delete(this.released); this.blocks.delete(this.released); }   // finished pieces
    return { sizes, data: concat(chunks) };
  }
}
