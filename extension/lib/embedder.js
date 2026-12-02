// -----
// The watermark image, exactly as core/fast_video.py make_watermark_image computes it:
//
//   for every 8x8 tile, 7 DCT slots (u+v in {2,3}) get  alpha * (+1 if bit else -1) * pattern,
//   optionally * strength[tile]; inverse DCT -> the brightness offsets to add to every frame.
//
// Slot order inside a tile and tile order (row-major) follow numpy's C order so the PRNG
// stream lines up. Output doubles are identical to Python; overlayToYuv420 then produces the
// same bytes as core/partial_video.py write_watermark_file (round half to even, +128, clip).
// -----
import { pattern as makePattern, shuffledOwners } from "./prng.js";
import { idctBlock } from "./dct8.js";
import { makePayload } from "./payload.js";

export const LOW = 2, HIGH = 3;
// (kr, kc) with LOW <= kr+kc <= HIGH, in numpy C order over the 8x8 mask
export const SLOTS = [];
for (let kr = 0; kr < 8; kr++) for (let kc = 0; kc < 8; kc++) if (kr + kc >= LOW && kr + kc <= HIGH) SLOTS.push(kr * 8 + kc);
const N_SLOTS = SLOTS.length;    // 7

/**
 * @param {number} W   frame width
 * @param {number} H   frame height
 * @param {number} fp   30-bit fingerprint (payload.js fingerprint())
 * @param {number|bigint} key
 * @param {number} alpha   maximum strength
 * @param {Float64Array|null} strength   per-tile factor (nbr*nbc, row-major) or null
 * @returns {Float64Array} W*H brightness offsets (row-major), 0 in the leftover border
 */
export function makeWatermarkImage(W, H, fp, key, alpha, strength = null) {
  const nbr = Math.floor(H / 8), nbc = Math.floor(W / 8);
  const nTiles = nbr * nbc, n = nTiles * N_SLOTS;
  const bits = makePayload(fp);
  const pat = makePattern(key, n);
  const owners = shuffledOwners(key, n, bits.length);
  if (strength && strength.length !== nTiles) throw new Error(`strength has ${strength.length} tiles, expected ${nTiles}`);

  const wm = new Float64Array(W * H);
  const F = new Float64Array(64), px = new Float64Array(64), tmp = new Float64Array(64);
  for (let t = 0; t < nTiles; t++) {
    F.fill(0);
    for (let k = 0; k < N_SLOTS; k++) {
      const i = t * N_SLOTS + k;
      const s = bits[owners[i]] === 1 ? 1.0 : -1.0;
      let v = alpha * s * pat[i];                          // same left-to-right order as numpy
      if (strength) v *= strength[t];
      F[SLOTS[k]] = v;
    }
    idctBlock(F, px, HIGH + 1, tmp);
    const r0 = Math.floor(t / nbc) * 8, c0 = (t % nbc) * 8;
    for (let r = 0; r < 8; r++) {
      const row = (r0 + r) * W + c0;
      for (let c = 0; c < 8; c++) wm[row + c] = px[r * 8 + c];
    }
  }
  return wm;
}

/** numpy.round: half to even. */
export function roundHalfEven(x) {
  const f = Math.floor(x), d = x - f;
  if (d < 0.5) return f;
  if (d > 0.5) return f + 1;
  return f % 2 === 0 ? f : f + 1;
}

/** One raw yuv420p frame: Y = clip(round(wm) + 128), U = V = 128. Same bytes as write_watermark_file. */
export function overlayToYuv420(wm, W, H) {
  const ySize = W * H, uvSize = Math.floor(H / 2) * Math.floor(W / 2) * 2;
  const out = new Uint8Array(ySize + uvSize);
  for (let i = 0; i < ySize; i++) {
    const v = roundHalfEven(wm[i]) + 128;
    out[i] = v < 0 ? 0 : v > 255 ? 255 : v;
  }
  out.fill(128, ySize);
  return out;
}
