// -----
// The audio watermark embedder. Mirrors embed_block() in core/audio_watermark.py bit for bit
// (tests/test_audio_match.py): same int16 samples out for the same int16 samples in.
//
// Tiles of 172 Hz x 93 ms in 1-8 kHz are made a little louder or quieter (+-depth dB) following
// the secret pattern; a gate turns the change off near the noise floor. The stream is processed
// in independent blocks of 1024 tiles (95.1 s = 4096 AAC frames); the noise floor is measured
// inside each block, so no pass over the whole lecture is needed and blocks can be done in any
// order.
//
// To stay identical to Python the maths uses only + - * / and Math.sqrt in a fixed order: the
// sine table, the FFT, log10 and exp are written out here and never come from Math.*.
// A two-channel frame is transformed as (left + i*right) in one complex FFT; the gains are real
// and symmetric, so both channels get exactly the same gain.
// -----
import { pattern, shuffledOwners } from "./prng.js";

export const N = 1024, HOP = 512, K = 8, BAND_BINS = 4, FIRST_BIN = 23, N_BANDS = 40, PERIOD = 256;
export const SLOTS = PERIOD * N_BANDS;
export const BLOCK_TILES = 1024, BLOCK_FRAMES = BLOCK_TILES * K, BLOCK = BLOCK_FRAMES * HOP;
const PAYLOAD_BITS = 112;
const FLOOR_PCT = 10, PEAK_PCT = 95, RANGE_DB = 60.0, GATE_LO = 3.0, GATE_SPAN = 9.0, EPS = 1e-7;
const LN2 = 0.6931471805599453, INV_LN10 = 0.4342944819032518, LN10_OVER_20 = 0.11512925464970229, SQRT_HALF = 0.7071067811865476;
const NB = N_BANDS * BAND_BINS;          // bins of the band on one side (160); stored: k then N-k

// ---------- tables ----------
const M = 4 * N;
const COS = new Float64Array(M), SIN = new Float64Array(M);
(function unitRoots() {
  COS[0] = 1.0; SIN[0] = 0.0;
  COS[M / 2] = -1.0; SIN[M / 2] = 0.0;
  COS[M / 4] = 0.0; SIN[M / 4] = 1.0;
  for (let k = M / 8; k >= 1; k >>= 1) {
    COS[k] = Math.sqrt((1.0 + COS[2 * k]) / 2.0);
    SIN[k] = SIN[2 * k] / (2.0 * COS[k]);
  }
  for (let k = 1; k < M; k++) {
    const low = k & -k;
    if (low !== k) {
      const a = k - low;
      COS[k] = COS[a] * COS[low] - SIN[a] * SIN[low];
      SIN[k] = SIN[a] * COS[low] + COS[a] * SIN[low];
    }
  }
})();
const WINDOW = new Float64Array(N);
for (let n = 0; n < N; n++) WINDOW[n] = SIN[2 * n + 1];
const REV = new Uint16Array(N);
for (let i = 0; i < N; i++) { let r = 0; for (let b = 0; b < 10; b++) r |= ((i >> b) & 1) << (9 - b); REV[i] = r; }

function fft(re, im, inverse) {
  for (let i = 0; i < N; i++) {
    const j = REV[i];
    if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let size = 2; size <= N; size <<= 1) {
    const half = size >> 1, step = N / size;
    for (let s = 0; s < N; s += size) {
      for (let k = 0; k < half; k++) {
        const c = COS[4 * k * step], w = inverse ? SIN[4 * k * step] : -SIN[4 * k * step];
        const a = s + k, b = a + half;
        const xr = re[b] * c - im[b] * w, xi = re[b] * w + im[b] * c;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
      }
    }
  }
}

// ---------- log10 and exp with a fixed recipe ----------
const f64 = new Float64Array(1), u32 = new Uint32Array(f64.buffer);
const HI = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1 ? 1 : 0;      // index of the high word
export function detLog10(x) {
  f64[0] = x;
  let e = ((u32[HI] >>> 20) & 0x7ff) - 1022;
  u32[HI] = (u32[HI] & 0x800fffff) | (1022 << 20);
  let m = f64[0];                                      // x = m * 2^e, 0.5 <= m < 1
  if (m < SQRT_HALF) { m = m * 2.0; e -= 1; }
  const s = (m - 1.0) / (m + 1.0), s2 = s * s;
  let p = 1.0 / 21.0;
  for (let d = 19; d >= 3; d -= 2) p = p * s2 + 1.0 / d;
  p = p * s2 + 1.0;
  return (e * LN2 + 2.0 * s * p) * INV_LN10;
}

export function detExpm1(x) {
  let p = 1.0;
  for (let j = 18; j >= 2; j--) p = 1.0 + x * p / j;
  return x * p;
}

// ---------- the secret pattern ----------
/** bits: 112 payload bits -> Float64Array(SLOTS): +1 = this tile louder, -1 = quieter. */
export function slotSigns(bits, key) {
  if (bits.length !== PAYLOAD_BITS) throw new Error("payload must be 112 bits");
  const pat = pattern(key, SLOTS), owners = shuffledOwners(key, SLOTS, PAYLOAD_BITS);
  const signs = new Float64Array(SLOTS);
  for (let i = 0; i < SLOTS; i++) signs[i] = pat[i] * (bits[owners[i]] === 1 ? 1.0 : -1.0);
  return signs;
}

/** How many blocks a stream of `total` samples (per channel) has. */
export const blockCount = (total) => Math.max(1, Math.ceil((total + HOP) / BLOCK));
/** Samples [start, end) of the stream that embedBlock(b) needs. */
export const blockInputRange = (b, total) => [Math.max(0, b * BLOCK - HOP), Math.min(total, (b + 1) * BLOCK)];

// work buffers, reused from block to block
let Zr = null, Zi = null, acc = null;
const re = new Float64Array(N), im = new Float64Array(N);

/**
 * Watermark block b.
 * pcm: Int16Array, interleaved, the samples blockInputRange(b, total) of the stream.
 * Returns an Int16Array (interleaved) for the stream range [start, min(end, (b+1)*BLOCK - HOP)):
 * the blocks' outputs one after the other are the watermarked stream. Unmarked samples come back
 * untouched.
 */
export function embedBlock(pcm, channels, b, signs, depthDb) {
  if (channels !== 1 && channels !== 2) throw new Error("audio mark: 1 or 2 channels only");
  const n = pcm.length / channels;
  const start = Math.max(0, b * BLOCK - HOP), end = start + n;
  const nf = Math.min(BLOCK_FRAMES, Math.ceil(end / HOP) + 1 - b * BLOCK_FRAMES);
  const nt = Math.ceil(nf / K);
  const lead = start - (b * BLOCK - HOP);
  const len = (nt * K + 1) * HOP;                       // local samples; local 0 = stream b*BLOCK - HOP
  const sample = (i, c) => { const j = i - lead; return j >= 0 && j < n ? pcm[j * channels + c] : 0; };

  if (!Zr || Zr.length < nt * K * 2 * NB) { Zr = new Float64Array(nt * K * 2 * NB); Zi = new Float64Array(nt * K * 2 * NB); }
  if (!acc || acc.length < len * 2) acc = new Float64Array(len * 2);
  acc.fill(0, 0, len * 2);

  // pass 1: spectra of the band, energy of every tile
  const E = new Float64Array(nt * N_BANDS);
  for (let j = 0; j < nf; j++) {
    const base = j * HOP;
    for (let i = 0; i < N; i++) {
      re[i] = sample(base + i, 0) / 32768.0 * WINDOW[i];
      im[i] = channels === 2 ? sample(base + i, 1) / 32768.0 * WINDOW[i] : 0.0;
    }
    fft(re, im, false);
    const z = j * 2 * NB, t = (j / K | 0) * N_BANDS;
    for (let band = 0; band < N_BANDS; band++) {
      let e = 0.0;
      for (let q = 0; q < BAND_BINS; q++) {
        const idx = band * BAND_BINS + q, k = FIRST_BIN + idx;
        Zr[z + idx] = re[k]; Zi[z + idx] = im[k];
        Zr[z + NB + idx] = re[N - k]; Zi[z + NB + idx] = im[N - k];
        e += (re[k] * re[k] + im[k] * im[k]) + (re[N - k] * re[N - k] + im[N - k] * im[N - k]);
      }
      E[t + band] += e;
    }
  }

  // the gate (psychoacoustic mask): 0 near the noise floor ... 1 under clear speech
  const gm1 = new Float64Array(nt * N_BANDS);           // gain - 1 per tile and band
  const col = new Float64Array(nt);
  const i10 = Math.floor((nt - 1) * FLOOR_PCT / 100), i95 = Math.floor((nt - 1) * PEAK_PCT / 100);
  for (let band = 0; band < N_BANDS; band++) {
    for (let t = 0; t < nt; t++) col[t] = E[t * N_BANDS + band];
    col.sort();
    const lo = 10.0 * detLog10(col[i10] + EPS), hi = 10.0 * detLog10(col[i95] + EPS);
    const floor = Math.max(lo, hi - RANGE_DB);
    for (let t = 0; t < nt; t++) {
      const L = 10.0 * detLog10(E[t * N_BANDS + band] + EPS);
      const m = Math.min(1.0, Math.max(0.0, (L - floor - GATE_LO) / GATE_SPAN));
      const row = (b * BLOCK_TILES + t) % PERIOD;
      gm1[t * N_BANDS + band] = detExpm1(signs[row * N_BANDS + band] * (depthDb * m * LN10_OVER_20));
    }
  }

  // pass 2: what the gain adds, back to samples, overlap-added
  for (let j = 0; j < nf; j++) {
    if (j === BLOCK_FRAMES - 1) break;                  // the last frame of a block carries nothing: blocks stay independent
    const t = (j / K | 0) * N_BANDS, z = j * 2 * NB;
    let any = false;
    for (let band = 0; band < N_BANDS; band++) if (gm1[t + band] !== 0) { any = true; break; }
    if (!any) continue;
    re.fill(0); im.fill(0);
    for (let band = 0; band < N_BANDS; band++) {
      const g = gm1[t + band];
      for (let q = 0; q < BAND_BINS; q++) {
        const idx = band * BAND_BINS + q, k = FIRST_BIN + idx;
        re[k] = g * Zr[z + idx]; im[k] = g * Zi[z + idx];
        re[N - k] = g * Zr[z + NB + idx]; im[N - k] = g * Zi[z + NB + idx];
      }
    }
    fft(re, im, true);
    const o = j * HOP * 2;
    for (let i = 0; i < N; i++) {
      acc[o + 2 * i] += re[i] * (1.0 / N) * WINDOW[i];
      acc[o + 2 * i + 1] += im[i] * (1.0 / N) * WINDOW[i];
    }
  }

  const outEnd = Math.min(end, (b + 1) * BLOCK - HOP), count = outEnd - start;
  const out = new Int16Array(count * channels);
  for (let i = 0; i < count; i++) {
    for (let c = 0; c < channels; c++) {
      const v = Math.floor(pcm[i * channels + c] + acc[(lead + i) * 2 + c] * 32768.0 + 0.5);
      out[i * channels + c] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
    }
  }
  return out;
}

/** Watermark a whole interleaved Int16Array at once (tests and short clips). */
export function embedAll(pcm, channels, signs, depthDb) {
  const total = pcm.length / channels, parts = [];
  let size = 0;
  for (let b = 0; b < blockCount(total); b++) {
    const [a, z] = blockInputRange(b, total);
    const y = embedBlock(pcm.subarray(a * channels, z * channels), channels, b, signs, depthDb);
    parts.push(y); size += y.length;
  }
  const out = new Int16Array(size);
  let pos = 0;
  for (const p of parts) { out.set(p, pos); pos += p.length; }
  return out;
}
