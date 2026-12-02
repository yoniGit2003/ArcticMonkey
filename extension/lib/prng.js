// -----
// Seeded PRNG shared with core/prng.py: xoshiro128** seeded by splitmix32.
// All arithmetic is exact 32-bit (Math.imul, >>> 0), so both sides produce identical numbers.
//   stream 0 -> the +1/-1 pattern,  stream 1 -> the owner shuffle.
// -----
const rotl = (x, k) => ((x << k) | (x >>> (32 - k))) >>> 0;

function splitmix32(state) {
  state = (state + 0x9e3779b9) >>> 0;
  let z = state;
  z = Math.imul(z ^ (z >>> 16), 0x21f0aaad) >>> 0;
  z = Math.imul(z ^ (z >>> 15), 0x735a2d97) >>> 0;
  z = (z ^ (z >>> 15)) >>> 0;
  return [state, z];
}

export class Xoshiro128 {
  constructor(key, stream) {
    const big = BigInt(key);
    const lo = Number(big & 0xffffffffn) >>> 0;
    const hi = Number((big >> 32n) & 0xffffffffn) >>> 0;
    let seed = (lo ^ rotl(hi, 16) ^ (Math.imul(stream, 0x9e3779b9) >>> 0)) >>> 0;
    const s = new Uint32Array(4);
    for (let i = 0; i < 4; i++) [seed, s[i]] = splitmix32(seed);
    if (!s[0] && !s[1] && !s[2] && !s[3]) s[0] = 1;
    this.s = s;
  }

  nextU32() {
    const s = this.s;
    const result = Math.imul(rotl(Math.imul(s[1], 5) >>> 0, 7), 9) >>> 0;
    const t = (s[1] << 9) >>> 0;
    s[2] ^= s[0];
    s[3] ^= s[1];
    s[1] ^= s[2];
    s[0] ^= s[3];
    s[2] ^= t;
    s[3] = rotl(s[3], 11);
    return result;
  }

  /** +1.0 or -1.0 from the top bit. */
  sign() { return this.nextU32() >>> 31 ? 1.0 : -1.0; }

  /** Integer in [0, n). */
  below(n) { return this.nextU32() % n; }
}

/** n values of +1/-1 (stream 0). */
export function pattern(key, n) {
  const rng = new Xoshiro128(key, 0);
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = rng.sign();
  return out;
}

/** [0..nBits-1, 0..] of length n, Fisher-Yates shuffled (stream 1). */
export function shuffledOwners(key, n, nBits) {
  const owners = new Uint16Array(n);
  for (let i = 0; i < n; i++) owners[i] = i % nBits;
  const rng = new Xoshiro128(key, 1);
  for (let i = n - 1; i > 0; i--) {
    const j = rng.below(i + 1);
    const t = owners[i]; owners[i] = owners[j]; owners[j] = t;
  }
  return owners;
}
