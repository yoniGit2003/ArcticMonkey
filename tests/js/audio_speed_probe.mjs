// node tests/js/audio_speed_probe.mjs <audio.m4a>
// Phase 6 estimate: how long would the extension need for the AUDIO watermark? Runs the three steps
// on a short AAC file with the ffmpeg.wasm core the extension ships (single thread), and prints the
// cost per hour of lecture:
//   1. decode AAC -> PCM (wasm)   2. the watermark maths in plain JS   3. encode PCM -> AAC 128k (wasm)
// Step 2 is the same amount of work as core/audio_watermark.py (per frame and channel: window, FFT 1024,
// gain on the 1-8 kHz bins, inverse FFT, window, overlap-add) but is NOT the real embedder: speed only.
import { readFileSync } from "node:fs";
import { loadCore } from "./wasm_core.js";

const N = 1024, HOP = 512, FS = 44100, CH = 2;

// ---- radix-2 FFT on separate real / imaginary arrays (in place) ----
const cosT = new Float64Array(N / 2), sinT = new Float64Array(N / 2), rev = new Uint16Array(N);
for (let i = 0; i < N / 2; i++) { cosT[i] = Math.cos(2 * Math.PI * i / N); sinT[i] = Math.sin(2 * Math.PI * i / N); }
for (let i = 0; i < N; i++) { let r = 0; for (let b = 0; b < 10; b++) r |= ((i >> b) & 1) << (9 - b); rev[i] = r; }
function fft(re, im, inverse) {
  for (let i = 0; i < N; i++) { const j = rev[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
  for (let size = 2; size <= N; size <<= 1) {
    const half = size >> 1, step = N / size;
    for (let s = 0; s < N; s += size) for (let k = 0; k < half; k++) {
      const c = cosT[k * step], w = inverse ? sinT[k * step] : -sinT[k * step];
      const a = s + k, b = a + half, xr = re[b] * c - im[b] * w, xi = re[b] * w + im[b] * c;
      re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
    }
  }
}

function markLikeWork(pcm) {                        // interleaved Float32Array -> same-size output
  const win = new Float64Array(N); for (let i = 0; i < N; i++) win[i] = Math.sin(Math.PI * (i + 0.5) / N);
  const n = pcm.length / CH, out = new Float32Array(pcm.length), re = new Float64Array(N), im = new Float64Array(N);
  const energy = new Float64Array(40);
  for (let start = 0; start + N <= n; start += HOP) {
    const g = 1 + 0.06 * (((start / HOP) >> 3) & 1 ? 1 : -1);
    for (let c = 0; c < CH; c++) {
      for (let i = 0; i < N; i++) { re[i] = pcm[(start + i) * CH + c] * win[i]; im[i] = 0; }
      fft(re, im, false);
      for (let b = 0; b < 40; b++) { let e = 0; for (let k = 23 + 4 * b; k < 27 + 4 * b; k++) e += re[k] * re[k] + im[k] * im[k]; energy[b] += Math.log(e + 1e-7); }
      for (let k = 23; k < 183; k++) { re[k] *= g; im[k] *= g; re[N - k] *= g; im[N - k] *= g; }
      fft(re, im, true);
      for (let i = 0; i < N; i++) out[(start + i) * CH + c] += re[i] * win[i] / N;
    }
  }
  return out;
}

const src = readFileSync(process.argv[2]);
const { exec, FS: fs, version } = await loadCore();
console.log(version);
const timed = async (name, fn) => { const t = performance.now(); const r = await fn(); const s = (performance.now() - t) / 1000; return [r, s, name]; };
const run = (args) => { const r = exec(args); if (r.ret !== 0) throw new Error(r.logs.slice(-8).join("\n")); return r; };

fs.writeFile("in.m4a", src);
const [, tDec] = await timed("decode", () => run(["-i", "in.m4a", "-vn", "-ac", String(CH), "-ar", String(FS), "-f", "f32le", "pcm.raw"]));
const raw = fs.readFile("pcm.raw");
const pcm = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
const seconds = pcm.length / CH / FS;
const [marked, tJs] = await timed("js", () => markLikeWork(pcm));
fs.writeFile("pcm.raw", new Uint8Array(marked.buffer));
const [, tEnc] = await timed("encode", () => run(["-f", "f32le", "-ar", String(FS), "-ac", String(CH), "-i", "pcm.raw", "-c:a", "aac", "-b:a", "128k", "-f", "mp4", "out.m4a"]));
const outSize = fs.readFile("out.m4a").length;

const perHour = (t) => (t / seconds * 3600).toFixed(0).padStart(5) + " s";
console.log(`input: ${(seconds / 60).toFixed(1)} min of audio, output ${(outSize / 1e6).toFixed(1)} MB`);
console.log(`                       this file    per hour of lecture`);
console.log(`decode AAC (wasm)      ${tDec.toFixed(1).padStart(6)} s   ${perHour(tDec)}`);
console.log(`watermark maths (JS)   ${tJs.toFixed(1).padStart(6)} s   ${perHour(tJs)}`);
console.log(`encode AAC 128k (wasm) ${tEnc.toFixed(1).padStart(6)} s   ${perHour(tEnc)}`);
const total = tDec + tJs + tEnc;
console.log(`total                  ${total.toFixed(1).padStart(6)} s   ${perHour(total)}   = ${(seconds / total).toFixed(0)}x real time, one thread`);
