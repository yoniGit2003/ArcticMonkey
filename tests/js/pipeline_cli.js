// node tests/js/pipeline_cli.js <in.mp4> <out.mp4> <fingerprint> [key=1234 audio=false audioDepth=1 ... workers=3 dump=marked.s16le]
// Runs extension/lib/pipeline.js on a file with the SAME ffmpeg.wasm core the extension ships.
//   workers=N   N ffmpeg instances, like the extension's worker pool. In Node they share one thread
//               and take turns (same result, no speed-up) unless threads=true is given
//   threads=true  every instance in its own thread, as in the browser: for speed measurements
//   dump=path   also write the watermarked PCM exactly as it goes into the AAC encoder (tests)
// "true"/"false" become booleans, numbers become numbers.
import { openSync, readSync, writeSync, fstatSync, closeSync, createWriteStream } from "node:fs";
import { loadCore } from "./wasm_core.js";
import { loadThreadedCore } from "./wasm_worker.js";
import { watermarkSource } from "../../extension/lib/pipeline.js";
import { BLOCK, HOP } from "../../extension/lib/audiomark.js";

const [inPath, outPath, fpArg, ...rest] = process.argv.slice(2);
const opts = Object.fromEntries(rest.map((kv) => { const [k, v] = kv.split("="); return [k, v === "true" ? true : v === "false" ? false : isNaN(v) ? v : Number(v)]; }));
const { workers = 1, dump = null, threads = false, ...pipelineOpts } = opts;

const fd = openSync(inPath, "r");
const source = {
  size: fstatSync(fd).size,
  slice: async (a, b) => { const buf = Buffer.alloc(b - a); readSync(fd, buf, 0, b - a, a); return new Uint8Array(buf.buffer, buf.byteOffset, buf.length); },
};
const cores = [];
for (let i = 0; i < workers; i++) cores.push(await (threads ? loadThreadedCore() : loadCore()));
console.log("core:", cores[0].version.split(" Copyright")[0], "from extension/vendor/ffmpeg");
const ws = createWriteStream(outPath);
const write = (bytes) => new Promise((res, rej) => ws.write(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length), (e) => (e ? rej(e) : res())));
const dumpFd = dump ? openSync(dump, "w") : null;
// block b holds the marked samples from b*BLOCK - HOP on (block 0 from 0)
const onAudioBlock = dump ? (b, pcm, ch) => writeSync(dumpFd, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength), 0, pcm.byteLength, Math.max(0, b * BLOCK - HOP) * ch * 2) : undefined;

const stats = await watermarkSource({ source, ffs: cores.map((c) => c.ff), fp: Number(fpArg), write, onAudioBlock, log: (l) => console.log(l), onProgress: (f, s) => process.stdout.write(`\r${(f * 100).toFixed(0).padStart(3)}% ${s}      `), ...pipelineOpts });
await new Promise((res) => ws.end(res));
closeSync(fd);
if (dumpFd !== null) closeSync(dumpFd);
console.log("\n" + JSON.stringify(stats));
for (const c of cores) if (c.close) c.close();
