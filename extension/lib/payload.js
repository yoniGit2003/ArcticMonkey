// -----
// Bit-for-bit mirror of core/payload.py:
//
//   username -> normalise -> SHA-256 -> top 30 bits  = the "fingerprint"
//   fingerprint (30) + CRC-32 (32) = 62 -> pad to 64 -> Hamming(7,4) -> 112 bits
//
// normalise: trim, lowercase, drop "DOMAIN\" and "@domain".
// fingerprint() is async (WebCrypto); everything after it is synchronous integer work.
// Runs in the extension (globalThis.crypto) and in Node >= 18 (tests).
// -----
export const FP_BITS = 30;
export const CRC_BITS = 32;

// ---------- number <-> list of bits ----------
export function intToBits(n, width) {
  const out = new Array(width);
  for (let i = 0; i < width; i++) out[i] = Math.floor(n / 2 ** (width - 1 - i)) & 1;
  return out;
}

export function bitsToInt(bits) {
  let n = 0;
  for (const b of bits) n = n * 2 + b;        // stays exact below 2^53
  return n;
}

// ---------- username -> fingerprint ----------
export function normalizeUsername(identity) {
  let s = String(identity).trim().toLowerCase();
  const at = s.indexOf("@");
  if (at !== -1) s = s.slice(0, at);
  const slash = s.lastIndexOf("\\");
  if (slash !== -1) s = s.slice(slash + 1);
  return s.trim();
}

async function subtle() {
  if (globalThis.crypto && globalThis.crypto.subtle) return globalThis.crypto.subtle;
  const { webcrypto } = await import("node:crypto");
  return webcrypto.subtle;
}

export async function fingerprint(identity) {
  const name = normalizeUsername(identity);
  if (!name) throw new Error("username is empty");
  const digest = new Uint8Array(await (await subtle()).digest("SHA-256", new TextEncoder().encode(name)));
  return new DataView(digest.buffer).getUint32(0, false) >>> (32 - FP_BITS);
}

// ---------- CRC-32 (zlib-compatible) ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function crc(bits) {
  const nBytes = Math.ceil(bits.length / 8);
  let n = bitsToInt(bits);
  const bytes = new Uint8Array(nBytes);
  for (let i = nBytes - 1; i >= 0; i--) { bytes[i] = n % 256; n = Math.floor(n / 256); }
  return intToBits(crc32(bytes), CRC_BITS);
}

// ---------- Hamming(7,4) ----------
export function hammingEncode([d1, d2, d3, d4]) {
  return [d1 ^ d2 ^ d4, d1 ^ d3 ^ d4, d1, d2 ^ d3 ^ d4, d2, d3, d4];
}

export function hammingDecode(c) {
  c = [...c];
  const s1 = c[0] ^ c[2] ^ c[4] ^ c[6];
  const s2 = c[1] ^ c[2] ^ c[5] ^ c[6];
  const s3 = c[3] ^ c[4] ^ c[5] ^ c[6];
  const wrong = s1 + 2 * s2 + 4 * s3;
  if (wrong) c[wrong - 1] ^= 1;
  return { data: [c[2], c[4], c[5], c[6]], fixed: wrong };
}

// ---------- the full pipeline ----------
/** fingerprint (30-bit integer) -> 112 bits */
export function makePayload(fp) {
  if (!Number.isInteger(fp) || fp < 0 || fp >= 2 ** FP_BITS) throw new Error(`${fp} is not a ${FP_BITS}-bit fingerprint`);
  let data = intToBits(fp, FP_BITS);
  data = data.concat(crc(data));
  while (data.length % 4) data.push(0);
  const out = [];
  for (let i = 0; i < data.length; i += 4) out.push(...hammingEncode(data.slice(i, i + 4)));
  return out;
}

export function readPayload(bits) {
  let data = [];
  let fixed = 0;
  for (let i = 0; i < bits.length; i += 7) {
    const r = hammingDecode(bits.slice(i, i + 7));
    data = data.concat(r.data);
    if (r.fixed) fixed++;
  }
  const fpBits = data.slice(0, FP_BITS);
  const crcBits = data.slice(FP_BITS, FP_BITS + CRC_BITS);
  if (crc(fpBits).join("") !== crcBits.join("")) return { fingerprint: null, fixed };
  return { fingerprint: bitsToInt(fpBits), fixed };
}

export function formatFingerprint(fp) {
  return `${fp} (0x${fp.toString(16).padStart(8, "0")})`;
}

export const PAYLOAD_BITS = makePayload(0).length;   // 112
