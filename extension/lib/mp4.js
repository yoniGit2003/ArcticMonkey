// -----
// ISO-BMFF (MP4) tools for the watermark pipeline:
//
//   parseMoov      sample tables of the source (dts/cts/size/offset/sync per sample, per track)
//   buildInit      a fragmented-MP4 init (ftyp + moov with empty stbl + mvex) for our output
//   buildFragment  one moof+mdat for a run of samples (what the copy path writes, no ffmpeg)
//   rewriteMoofs   take ffmpeg's fragments for a re-encoded piece and move them into the source
//                  timeline (tfdt), point them at stsd entry #2 (the encoder's SPS/PPS) and
//                  renumber them
//   glue helpers   initSegment / fragments / moovBox / videoSampleEntries (phase-3 HLS path)
//
// All timestamps are plain Numbers (< 2^53: 24 h at a 90 kHz timescale is 7.8e9).
// -----
const te = new TextDecoder("ascii");
const enc = new TextEncoder();

// ---------- generic box walking ----------
export function listBoxes(u8, start = 0, end = u8.length) {
  const dv = dvOf(u8);
  const out = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = dv.getUint32(pos, false);
    const type = te.decode(u8.subarray(pos + 4, pos + 8));
    let header = 8;
    if (size === 1) { size = Number(dv.getBigUint64(pos + 8, false)); header = 16; }
    else if (size === 0) size = end - pos;
    if (size < header) throw new Error(`bad box size at ${pos}`);
    out.push({ type, start: pos, end: Math.min(pos + size, end), header });
    pos += size;
  }
  return out;
}

const dvOf = (u8) => new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
const child = (u8, box, type) => listBoxes(u8, box.start + box.header, box.end).find((b) => b.type === type);
const children = (u8, box, type) => listBoxes(u8, box.start + box.header, box.end).filter((b) => b.type === type);

// ---------- box building ----------
function u32(n) { const b = new Uint8Array(4); dvOf(b).setUint32(0, n >>> 0, false); return b; }
function u64(n) { const b = new Uint8Array(8); dvOf(b).setBigUint64(0, BigInt(Math.round(n)), false); return b; }
function u16(n) { const b = new Uint8Array(2); dvOf(b).setUint16(0, n & 0xffff, false); return b; }
function i32(n) { const b = new Uint8Array(4); dvOf(b).setInt32(0, n | 0, false); return b; }
function i64(n) { const b = new Uint8Array(8); dvOf(b).setBigInt64(0, BigInt(Math.round(n)), false); return b; }
function box(type, ...parts) {
  const body = concat(parts.map((p) => (typeof p === "string" ? enc.encode(p) : p)));
  return concat([u32(8 + body.length), enc.encode(type), body]);
}
function fullbox(type, version, flags, ...parts) {
  return box(type, new Uint8Array([version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255]), ...parts);
}
const zeros = (n) => new Uint8Array(n);
const MATRIX = concat([u32(0x10000), u32(0), u32(0), u32(0), u32(0x10000), u32(0), u32(0), u32(0), u32(0x40000000)]);

// ---------- source parsing ----------
/**
 * moov bytes -> { timescale, duration, tracks: [Track] }
 * Track: { id, handler ('vide'|'soun'), timescale, duration, sampleEntry (bytes of the first stsd
 *          entry), elst (bytes of the elst box or null), width, height, n,
 *          dts, cts, size, offset (Float64Array/Int32Array/Uint32Array/Float64Array), sync (Uint8Array) }
 */
export function parseMoov(moov) {
  const dv = dvOf(moov);
  const root = { start: 0, end: moov.length, header: 8 };
  const mvhd = child(moov, root, "mvhd");
  const mv = mvhd && (moov[mvhd.start + 8] === 1 ? { timescale: dv.getUint32(mvhd.start + 28, false), duration: Number(dv.getBigUint64(mvhd.start + 32, false)) }
                                                : { timescale: dv.getUint32(mvhd.start + 20, false), duration: dv.getUint32(mvhd.start + 24, false) });
  const tracks = [];
  for (const trak of children(moov, root, "trak")) {
    const tkhd = child(moov, trak, "tkhd");
    const id = moov[tkhd.start + 8] === 1 ? dv.getUint32(tkhd.start + 28, false) : dv.getUint32(tkhd.start + 20, false);
    const edts = child(moov, trak, "edts");
    const elst = edts ? child(moov, edts, "elst") : null;
    const mdia = child(moov, trak, "mdia");
    const mdhd = child(moov, mdia, "mdhd");
    const v = moov[mdhd.start + 8];
    const timescale = v === 1 ? dv.getUint32(mdhd.start + 28, false) : dv.getUint32(mdhd.start + 20, false);
    const duration = v === 1 ? Number(dv.getBigUint64(mdhd.start + 32, false)) : dv.getUint32(mdhd.start + 24, false);
    const hdlr = child(moov, mdia, "hdlr");
    const handler = te.decode(moov.subarray(hdlr.start + 16, hdlr.start + 20));
    if (handler !== "vide" && handler !== "soun") continue;
    const stbl = child(moov, child(moov, mdia, "minf"), "stbl");
    const stsd = child(moov, stbl, "stsd");
    const entry = listBoxes(moov, stsd.start + 16, stsd.end)[0];
    const sampleEntry = moov.slice(entry.start, entry.end);
    const t = { id, handler, timescale, duration, sampleEntry, elst: elst ? moov.slice(elst.start, elst.end) : null, width: 0, height: 0 };
    if (handler === "vide") { t.width = dv.getUint16(entry.start + 32, false); t.height = dv.getUint16(entry.start + 34, false); }
    Object.assign(t, readSampleTable(moov, stbl));
    tracks.push(t);
  }
  return { timescale: mv ? mv.timescale : 1000, duration: mv ? mv.duration : 0, tracks };
}

function readSampleTable(moov, stbl) {
  const dv = dvOf(moov);
  const get = (type) => child(moov, stbl, type);
  // sizes
  const stsz = get("stsz");
  const constSize = dv.getUint32(stsz.start + 12, false);
  const n = dv.getUint32(stsz.start + 16, false);
  const size = new Uint32Array(n);
  for (let i = 0; i < n; i++) size[i] = constSize || dv.getUint32(stsz.start + 20 + 4 * i, false);
  // decode times
  const stts = get("stts");
  const dts = new Float64Array(n);
  let si = 0, t = 0;
  const nStts = dv.getUint32(stts.start + 12, false);
  for (let e = 0; e < nStts; e++) {
    const count = dv.getUint32(stts.start + 16 + 8 * e, false), delta = dv.getUint32(stts.start + 20 + 8 * e, false);
    for (let k = 0; k < count && si < n; k++) { dts[si++] = t; t += delta; }
  }
  const lastDelta = nStts ? dv.getUint32(stts.start + 20 + 8 * (nStts - 1), false) : 0;
  // composition offsets
  const cts = new Int32Array(n);
  const ctts = get("ctts");
  if (ctts) {
    const v1 = moov[ctts.start + 8] === 1;
    let i = 0;
    const nC = dv.getUint32(ctts.start + 12, false);
    for (let e = 0; e < nC; e++) {
      const count = dv.getUint32(ctts.start + 16 + 8 * e, false);
      const off = v1 ? dv.getInt32(ctts.start + 20 + 8 * e, false) : dv.getUint32(ctts.start + 20 + 8 * e, false) | 0;
      for (let k = 0; k < count && i < n; k++) cts[i++] = off;
    }
  }
  // sync samples
  const sync = new Uint8Array(n);
  const stss = get("stss");
  if (stss) {
    const nS = dv.getUint32(stss.start + 12, false);
    for (let e = 0; e < nS; e++) { const s = dv.getUint32(stss.start + 16 + 4 * e, false) - 1; if (s < n) sync[s] = 1; }
  } else sync.fill(1);
  // offsets via stsc + stco/co64
  const stsc = get("stsc");
  const stco = get("stco"), co64 = get("co64");
  const nChunks = stco ? dv.getUint32(stco.start + 12, false) : dv.getUint32(co64.start + 12, false);
  const chunkOffset = (c) => (stco ? dv.getUint32(stco.start + 16 + 4 * c, false) : Number(dv.getBigUint64(co64.start + 16 + 8 * c, false)));
  const nStsc = dv.getUint32(stsc.start + 12, false);
  const runs = [];
  for (let e = 0; e < nStsc; e++) runs.push({ first: dv.getUint32(stsc.start + 16 + 12 * e, false) - 1, per: dv.getUint32(stsc.start + 20 + 12 * e, false) });
  const offset = new Float64Array(n);
  let sample = 0;
  for (let r = 0; r < runs.length && sample < n; r++) {
    const last = r + 1 < runs.length ? runs[r + 1].first : nChunks;
    for (let c = runs[r].first; c < last && sample < n; c++) {
      let pos = chunkOffset(c);
      for (let k = 0; k < runs[r].per && sample < n; k++) { offset[sample] = pos; pos += size[sample]; sample++; }
    }
  }
  return { n, dts, cts, size, offset, sync, lastDelta };
}

/** Decode-time duration of sample i (dts[i+1]-dts[i], or the stts delta for the last). */
export const sampleDuration = (t, i) => (i + 1 < t.n ? t.dts[i + 1] - t.dts[i] : t.lastDelta);

// ---------- output init ----------
/**
 * tracks: [{ id, handler, timescale, duration, sampleEntries: [bytes...], elst: bytes|null, width, height }]
 * Returns ftyp + moov (empty stbl, mvex with trex per track, mehd with the total duration).
 */
export function buildInit({ timescale, duration, tracks }) {
  const ftyp = box("ftyp", "isom", u32(512), "isom", "iso2", "avc1", "mp41");
  const mvhd = fullbox("mvhd", 1, 0, u64(0), u64(0), u32(timescale), u64(duration), u32(0x10000), u16(0x100), zeros(10), MATRIX, zeros(24), u32(Math.max(...tracks.map((t) => t.id)) + 1));
  const traks = tracks.map((t) => {
    const isVideo = t.handler === "vide";
    const tkhd = fullbox("tkhd", 1, 3, u64(0), u64(0), u32(t.id), u32(0), u64(Math.round(t.duration * timescale / t.timescale)), zeros(8), u16(0), u16(0), u16(isVideo ? 0 : 0x100), u16(0), MATRIX,
                         u32(isVideo ? t.width << 16 : 0), u32(isVideo ? t.height << 16 : 0));
    const edts = t.elst ? box("edts", t.elst) : new Uint8Array(0);
    const mdhd = fullbox("mdhd", 1, 0, u64(0), u64(0), u32(t.timescale), u64(t.duration), u16(0x55c4), u16(0));
    const hdlr = fullbox("hdlr", 0, 0, u32(0), t.handler, zeros(12), isVideo ? "VideoHandler\0" : "SoundHandler\0");
    const mhd = isVideo ? fullbox("vmhd", 0, 1, zeros(8)) : fullbox("smhd", 0, 0, zeros(4));
    const dinf = box("dinf", fullbox("dref", 0, 0, u32(1), fullbox("url ", 0, 1)));
    const stsd = fullbox("stsd", 0, 0, u32(t.sampleEntries.length), ...t.sampleEntries);
    const stbl = box("stbl", stsd, fullbox("stts", 0, 0, u32(0)), fullbox("stsc", 0, 0, u32(0)), fullbox("stsz", 0, 0, u32(0), u32(0)), fullbox("stco", 0, 0, u32(0)));
    const minf = box("minf", mhd, dinf, stbl);
    return box("trak", tkhd, edts, box("mdia", mdhd, hdlr, minf));
  });
  const mvex = box("mvex", fullbox("mehd", 1, 0, u64(duration)), ...tracks.map((t) => fullbox("trex", 0, 0, u32(t.id), u32(1), u32(0), u32(0), u32(0))));
  return concat([ftyp, box("moov", mvhd, ...traks, mvex)]);
}

// ---------- the re-encoded audio track ----------
/** An 'mp4a' sample entry for AAC-LC (what ffmpeg's encoder produces as ADTS, without the headers). */
export function aacSampleEntry({ rate, channels, rateIndex, bitrate }) {
  const asc = new Uint8Array([(2 << 3) | (rateIndex >> 1), ((rateIndex & 1) << 7) | (channels << 3)]);   // AudioSpecificConfig: LC
  const decSpecific = concat([new Uint8Array([0x05, asc.length]), asc]);
  const decConfig = concat([new Uint8Array([0x04, 13 + decSpecific.length, 0x40, 0x15, 0, 0, 0]), u32(bitrate), u32(bitrate), decSpecific]);
  const slConfig = new Uint8Array([0x06, 0x01, 0x02]);
  const es = concat([new Uint8Array([0x03, 3 + decConfig.length + slConfig.length, 0, 0, 0]), decConfig, slConfig]);
  return box("mp4a", zeros(6), u16(1), zeros(8), u16(channels), u16(16), zeros(4), u16(rate), u16(0), fullbox("esds", 0, 0, es));
}

/**
 * The source track's edit list with every media time moved `skip` samples later (the new track
 * has that many extra samples in front). No edit list in the source: one that just skips them.
 * Assumes the new track keeps the source's media timescale.
 */
export function shiftedElst(elst, skip, movieDuration) {
  const entries = [];
  if (elst) {
    const dv = dvOf(elst), v1 = elst[8] === 1, count = dv.getUint32(12, false);
    for (let i = 0, p = 16; i < count; i++, p += v1 ? 20 : 12) {
      entries.push(v1 ? { dur: Number(dv.getBigUint64(p, false)), time: Number(dv.getBigInt64(p + 8, false)), rate: dv.getUint32(p + 16, false) }
                      : { dur: dv.getUint32(p, false), time: dv.getInt32(p + 4, false), rate: dv.getUint32(p + 8, false) });
    }
  }
  if (!entries.some((e) => e.time >= 0)) entries.push({ dur: movieDuration, time: 0, rate: 0x10000 });
  return fullbox("elst", 1, 0, u32(entries.length), ...entries.map((e) => concat([u64(e.dur), i64(e.time < 0 ? -1 : e.time + skip), u32(e.rate)])));
}

// ---------- output fragments (copy path) ----------
const FLAG_SYNC = 0x02000000, FLAG_NONSYNC = 0x01010000;

/**
 * One moof + mdat for samples [from, to) of track t, data = their bytes concatenated.
 * tfdt = dts of the first sample (source timeline). sdi = stsd entry (1-based).
 */
export function buildFragment(seq, t, from, to, data, sdi = 1) {
  const count = to - from;
  const rows = new Uint8Array(count * 16);
  const dv = dvOf(rows);
  let hasCts = false;
  for (let i = 0; i < count; i++) {
    const s = from + i;
    dv.setUint32(i * 16, sampleDuration(t, s), false);
    dv.setUint32(i * 16 + 4, t.size[s], false);
    dv.setUint32(i * 16 + 8, t.sync[s] ? FLAG_SYNC : FLAG_NONSYNC, false);
    dv.setInt32(i * 16 + 12, t.cts[s], false);
    if (t.cts[s]) hasCts = true;
  }
  const trunFlags = 0x1 | 0x100 | 0x200 | 0x400 | (hasCts ? 0x800 : 0);
  const trunRows = hasCts ? rows : stripCts(rows, count);
  const build = (dataOffset) => box("moof", fullbox("mfhd", 0, 0, u32(seq)),
    box("traf", fullbox("tfhd", 0, 0x020002, u32(t.id), u32(sdi)), fullbox("tfdt", 1, 0, u64(t.dts[from])),
        fullbox("trun", 1, trunFlags, u32(count), i32(dataOffset), trunRows)));
  const size = build(0).length;
  return concat([build(size + 8), box("mdat", data)]);
}

function stripCts(rows, count) {
  const out = new Uint8Array(count * 12);
  for (let i = 0; i < count; i++) out.set(rows.subarray(i * 16, i * 16 + 12), i * 12);
  return out;
}

// ---------- re-encoded pieces (ffmpeg output -> source timeline) ----------
/**
 * Parse a single-traf moof: { trackId, tfdt, samples: [{dur, size, flags, cts}] } with tfhd
 * defaults applied. ffmpeg writes these with default_base_moof and one trun per traf.
 */
export function readMoof(moof) {
  const dv = dvOf(moof);
  const traf = listBoxes(moof, 8, moof.length).find((b) => b.type === "traf");
  const tfhd = child(moof, traf, "tfhd");
  const hf = dv.getUint32(tfhd.start + 8, false) & 0xffffff;
  const trackId = dv.getUint32(tfhd.start + 12, false);
  let p = tfhd.start + 16 + (hf & 0x1 ? 8 : 0) + (hf & 0x2 ? 4 : 0);
  const defDur = hf & 0x8 ? dv.getUint32(p, false) : 0; p += hf & 0x8 ? 4 : 0;
  const defSize = hf & 0x10 ? dv.getUint32(p, false) : 0; p += hf & 0x10 ? 4 : 0;
  const defFlags = hf & 0x20 ? dv.getUint32(p, false) : 0;
  const tfdtBox = child(moof, traf, "tfdt");
  const tfdt = moof[tfdtBox.start + 8] === 1 ? Number(dv.getBigUint64(tfdtBox.start + 12, false)) : dv.getUint32(tfdtBox.start + 12, false);
  const samples = [];
  for (const trun of children(moof, traf, "trun")) {
    const flags = dv.getUint32(trun.start + 8, false) & 0xffffff;
    const version = moof[trun.start + 8];
    const count = dv.getUint32(trun.start + 12, false);
    let pos = trun.start + 16 + (flags & 0x1 ? 4 : 0);
    const firstFlags = flags & 0x4 ? dv.getUint32(pos, false) : null; pos += flags & 0x4 ? 4 : 0;
    for (let i = 0; i < count; i++) {
      const s = { dur: defDur, size: defSize, flags: i === 0 && firstFlags !== null ? firstFlags : defFlags, cts: 0 };
      if (flags & 0x100) { s.dur = dv.getUint32(pos, false); pos += 4; }
      if (flags & 0x200) { s.size = dv.getUint32(pos, false); pos += 4; }
      if (flags & 0x400) { s.flags = dv.getUint32(pos, false); pos += 4; }
      if (flags & 0x800) { s.cts = version ? dv.getInt32(pos, false) : dv.getUint32(pos, false); pos += 4; }
      samples.push(s);
    }
  }
  return { trackId, tfdt, samples };
}

/**
 * ffmpeg piece bytes (ftyp moov moof mdat ...) -> fragments moved into the source timeline.
 * The re-encoded frames, in decode order, take the source piece's dts slots (dtsSlots[k]) so the
 * decode timeline stays continuous across copy/encode boundaries; their pts are kept
 * (shifted by ptsDelta from ffmpeg's 0-based timeline), cts is recomputed; tfhd says
 * sample_description_index = sdi; mfhd is renumbered from seq. Returns { bytes, nextSeq }.
 */
export function rewriteMoofs(piece, { seq, sdi, ptsDelta, dtsSlots, trackId }) {
  const out = [];
  let k = 0;
  const boxes = listBoxes(piece);
  for (let bi = 0; bi < boxes.length; bi++) {
    const b = boxes[bi];
    if (b.type !== "moof") continue;
    const mdat = boxes[bi + 1];
    if (!mdat || mdat.type !== "mdat") throw new Error("moof not followed by mdat");
    const m = readMoof(piece.subarray(b.start, b.end));
    const n = m.samples.length;
    if (k + n > dtsSlots.length) throw new Error(`encoder produced more frames (${k + n}+) than the source piece (${dtsSlots.length})`);
    const rows = new Uint8Array(n * 16);
    const dv = dvOf(rows);
    let pts = m.tfdt;
    for (let i = 0; i < n; i++) {
      const s = m.samples[i];
      const absPts = pts + s.cts + ptsDelta;
      const dts = dtsSlots[k + i];
      const dur = k + i + 1 < dtsSlots.length ? dtsSlots[k + i + 1] - dts : s.dur;
      const cts = absPts - dts;
      if (cts < 0) throw new Error(`negative composition offset at frame ${k + i}: encoder reorder delay exceeds the source's (encoder dts ${pts} cts ${s.cts} dur ${s.dur}, ptsDelta ${ptsDelta}, source dts ${dts}, fragment ${seq} with ${n} samples from ${k})`);
      dv.setUint32(i * 16, dur, false);
      dv.setUint32(i * 16 + 4, s.size, false);
      dv.setUint32(i * 16 + 8, s.flags, false);
      dv.setInt32(i * 16 + 12, cts, false);
      pts += s.dur;
    }
    const build = (dataOffset) => box("moof", fullbox("mfhd", 0, 0, u32(seq)),
      box("traf", fullbox("tfhd", 0, 0x020002, u32(trackId), u32(sdi)), fullbox("tfdt", 1, 0, u64(dtsSlots[k])),
          fullbox("trun", 1, 0x1 | 0x100 | 0x200 | 0x400 | 0x800, u32(n), i32(dataOffset), rows)));
    const size = build(0).length;
    out.push(build(size + 8), piece.subarray(mdat.start, mdat.end));
    k += n;
    seq++;
  }
  if (k !== dtsSlots.length) throw new Error(`encoder produced ${k} frames, source piece has ${dtsSlots.length}`);
  return { bytes: concat(out), nextSeq: seq };
}

// ---------- glue helpers (phase-3 HLS path and tests) ----------
export function initSegment(u8) {
  const parts = listBoxes(u8).filter((b) => b.type === "ftyp" || b.type === "moov");
  return concat(parts.map((b) => u8.subarray(b.start, b.end)));
}

export function moovBox(u8) {
  const b = listBoxes(u8).find((x) => x.type === "moov");
  if (!b) throw new Error("no moov box");
  return u8.slice(b.start, b.end);
}

/** Fragments of a piece (no ftyp/moov/mfra/sidx/free), moof sequence numbers from firstSeq. */
export function fragments(u8, firstSeq = 1) {
  const keep = listBoxes(u8).filter((b) => !["ftyp", "moov", "mfra", "sidx", "free"].includes(b.type));
  const parts = [];
  let seq = firstSeq;
  for (const b of keep) {
    let bx = u8.subarray(b.start, b.end);
    if (b.type === "moof") {
      bx = bx.slice();
      const dv = dvOf(bx);
      for (const c of listBoxes(bx, 8, bx.length)) if (c.type === "mfhd") { dv.setUint32(c.start + 12, seq++, false); break; }
    }
    parts.push(bx);
  }
  return { bytes: concat(parts), nextSeq: seq };
}

/** The video trak's stsd entries (e.g. one 'avc1' box) of a moov. */
export function videoSampleEntries(moov) {
  const t = parseMoov(moov).tracks.find((x) => x.handler === "vide");
  if (!t) throw new Error("no video track");
  // parseMoov keeps only the first entry; re-read all of them
  const root = { start: 0, end: moov.length, header: 8 };
  for (const trak of children(moov, root, "trak")) {
    const mdia = child(moov, trak, "mdia");
    const hdlr = child(moov, mdia, "hdlr");
    if (te.decode(moov.subarray(hdlr.start + 16, hdlr.start + 20)) !== "vide") continue;
    const stsd = child(moov, child(moov, child(moov, mdia, "minf"), "stbl"), "stsd");
    const count = dvOf(moov).getUint32(stsd.start + 12, false);
    return listBoxes(moov, stsd.start + 16, stsd.end).slice(0, count).map((e) => moov.slice(e.start, e.end));
  }
  throw new Error("no video track");
}

export function concat(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) { out.set(p, pos); pos += p.length; }
  return out;
}
