// Test helper for tests/test_overlay_match.py.
//   node overlay_cli.js prng <key> <stream> <n>                      -> n uint32 values, one per line
//   node overlay_cli.js owners <key> <n> <nBits>                     -> owners as "a b c ..."
//   node overlay_cli.js overlay <W> <H> <fingerprint> <key> <alpha> <out.yuv> [strength.f64]
//        strength.f64: raw little-endian float64 tiles, (H/8)*(W/8) of them, row-major
import { readFileSync, writeFileSync } from "node:fs";
import { Xoshiro128, shuffledOwners } from "../../extension/lib/prng.js";
import { makeWatermarkImage, overlayToYuv420 } from "../../extension/lib/embedder.js";

const [mode, ...a] = process.argv.slice(2);
if (mode === "prng") {
  const rng = new Xoshiro128(BigInt(a[0]), Number(a[1]));
  for (let i = 0; i < Number(a[2]); i++) console.log(rng.nextU32());
} else if (mode === "owners") {
  console.log(Array.from(shuffledOwners(BigInt(a[0]), Number(a[1]), Number(a[2]))).join(" "));
} else if (mode === "overlay") {
  const [W, H, fp, key, alpha, out, strengthPath] = a;
  let strength = null;
  if (strengthPath) {
    const buf = readFileSync(strengthPath);
    strength = new Float64Array(buf.buffer, buf.byteOffset, buf.byteLength / 8);
  }
  const t0 = performance.now();
  const wm = makeWatermarkImage(Number(W), Number(H), Number(fp), BigInt(key), Number(alpha), strength);
  const bytes = overlayToYuv420(wm, Number(W), Number(H));
  const ms = performance.now() - t0;
  writeFileSync(out, bytes);
  // also the raw doubles, to compare before rounding
  writeFileSync(out + ".f64", Buffer.from(wm.buffer));
  console.log(`${bytes.length} bytes in ${ms.toFixed(0)} ms`);
} else {
  console.error("unknown mode"); process.exit(2);
}
