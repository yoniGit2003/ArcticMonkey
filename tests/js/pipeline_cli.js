// node tests/js/pipeline_cli.js <in.mp4> <out.mp4> <fingerprint> [key=1234 alpha=30 floor=0 everyNth=6 preset=ultrafast]
// Runs extension/lib/pipeline.js on a file with the SAME ffmpeg.wasm core the extension ships.
import { openSync, readSync, fstatSync, closeSync, createWriteStream } from "node:fs";
import { loadCore } from "./wasm_core.js";
import { watermarkSource } from "../../extension/lib/pipeline.js";

const [inPath, outPath, fpArg, ...rest] = process.argv.slice(2);
const opts = Object.fromEntries(rest.map((kv) => { const [k, v] = kv.split("="); return [k, isNaN(v) ? v : Number(v)]; }));

const fd = openSync(inPath, "r");
const source = {
  size: fstatSync(fd).size,
  slice: async (a, b) => { const buf = Buffer.alloc(b - a); readSync(fd, buf, 0, b - a, a); return new Uint8Array(buf.buffer, buf.byteOffset, buf.length); },
};
const { ff, version } = await loadCore();
console.log("core:", version.split(" Copyright")[0], "from extension/vendor/ffmpeg");
const ws = createWriteStream(outPath);
const write = (bytes) => new Promise((res, rej) => ws.write(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length), (e) => (e ? rej(e) : res())));

const stats = await watermarkSource({ source, ff, fp: Number(fpArg), write, log: (l) => console.log(l), onProgress: (f, s) => process.stdout.write(`\r${(f * 100).toFixed(0).padStart(3)}% ${s}      `), ...opts });
await new Promise((res) => ws.end(res));
closeSync(fd);
console.log("\n" + JSON.stringify(stats));
