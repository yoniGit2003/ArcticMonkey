// node tests/js/audiomark_cli.js <in.s16le> <out.s16le> <channels> <fingerprint> <key> <depthDb>
// Runs extension/lib/audiomark.js on raw interleaved 16-bit PCM (for tests/test_audio_match.py).
import { readFileSync, writeFileSync } from "node:fs";
import { makePayload } from "../../extension/lib/payload.js";
import { slotSigns, embedAll } from "../../extension/lib/audiomark.js";

const [inPath, outPath, channels, fp, key, depth] = process.argv.slice(2);
const buf = readFileSync(inPath);
const pcm = new Int16Array(buf.buffer, buf.byteOffset, buf.length / 2);
const t0 = performance.now();
const out = embedAll(pcm, Number(channels), slotSigns(makePayload(Number(fp)), Number(key)), Number(depth));
console.log(`${(performance.now() - t0).toFixed(0)} ms`);
writeFileSync(outPath, Buffer.from(out.buffer, out.byteOffset, out.byteLength));
