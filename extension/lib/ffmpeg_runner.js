// -----
// ffmpeg.wasm wrapper (@ffmpeg/ffmpeg 0.12 API). Everything is loaded from files bundled in the
// extension (MV3 forbids blob: and remote code). Single-threaded core for now.
//
// Exposes the file-system methods the pipeline needs (writeFile/readFile/deleteFile) so that the
// SAME object works for lib/pipeline.js here and for the Node adapter in tests/js/pipeline_cli.js.
// -----
import { FFmpeg } from "../vendor/ffmpeg/index.js";

const url = (f) => chrome.runtime.getURL("vendor/ffmpeg/" + f);

export class Runner {
  constructor(onLog = () => {}) {
    this.ff = new FFmpeg();
    this.logs = [];
    this.execs = 0;
    this.ff.on("log", ({ message }) => { if (this.logs.length < 2000) this.logs.push(message); onLog(message); });
  }

  async load() {
    await this.ff.load({ classWorkerURL: url("worker.js"), coreURL: url("ffmpeg-core.js"), wasmURL: url("ffmpeg-core.wasm") });
    this.execs = 0;
  }

  /** A fresh worker and core (files in its file system are lost). See Pool in lib/pipeline.js. */
  async restart() {
    this.ff.terminate();
    await this.load();
  }

  // ---- file system (0.12 API) ----
  writeFile(name, data) { return this.ff.writeFile(name, data); }
  readFile(name) { return this.ff.readFile(name, "binary"); }
  deleteFile(name) { return this.ff.deleteFile(name); }

  async exec(args) {
    this.logs = [];
    this.execs++;
    const ret = await this.ff.exec(args);
    if (ret !== 0) throw new Error(`ffmpeg exited with ${ret}:\n` + this.logs.filter((l) => /error|invalid|fail|not |unable/i.test(l)).slice(-12).join("\n"));
    return this.logs;
  }

  /** Stream info of a TS/MP4 blob: { start, width, height, fps, hasAudio } (from ffmpeg's own banner). */
  async probe(bytes) {
    await this.ff.writeFile("probe.bin", bytes);
    try { await this.ff.exec(["-i", "probe.bin", "-c", "copy", "-f", "null", "-"]); } catch { /* exit code is irrelevant */ }
    const text = this.logs.join("\n");
    const start = Number((text.match(/Duration: [^,]*, start: ([-\d.]+)/) || [])[1] ?? 0);
    const v = text.match(/Video: .*?(\d{2,5})x(\d{2,5})[,\s].*?([\d.]+) fps/);
    await this.ff.deleteFile("probe.bin");
    return { start, width: v ? Number(v[1]) : null, height: v ? Number(v[2]) : null, fps: v ? Number(v[3]) : null, hasAudio: /Audio: /.test(text) };
  }

  /**
   * Remux one group of MPEG-TS bytes to fragmented MP4 without re-encoding, keeping the
   * original timestamps (shifted by -offset, the stream's start, so the file begins at 0) so
   * that all groups' fragments form one continuous timeline. (phase-3 HLS path)
   */
  static MOVFLAGS = "frag_keyframe+delay_moov+default_base_moof+frag_discont";

  async remuxCopy(tsBytes, offset) {
    await this.ff.writeFile("in.ts", tsBytes);
    await this.exec(["-copyts", "-avoid_negative_ts", "disabled", "-itsoffset", String(-offset), "-i", "in.ts",
                     "-map", "0:v:0", "-map", "0:a?", "-c", "copy", "-bsf:a", "aac_adtstoasc",
                     "-movflags", Runner.MOVFLAGS, "-f", "mp4", "out.mp4"]);
    const out = await this.ff.readFile("out.mp4");
    await this.ff.deleteFile("in.ts");
    await this.ff.deleteFile("out.mp4");
    return out;
  }

  terminate() { this.ff.terminate(); }
}

/**
 * Smoke test of exactly what the pipeline does, in whatever context calls it (the offscreen
 * document in Chrome, Node in the tests): load, writeFile a tiny synthetic yuv420p clip, encode
 * it with libx264 + the grainmerge blend used for watermarking, readFile the result, deleteFile.
 * Returns a one-line report; throws with the failing step on error.
 */
export async function selfTest(ff) {
  const W = 64, H = 48, N = 10, frame = W * H + 2 * (W / 2) * (H / 2);
  const raw = new Uint8Array(frame * N);
  for (let f = 0; f < N; f++) for (let i = 0; i < W * H; i++) raw[f * frame + i] = (i % W) * 4 + f * 10;   // moving gradient
  raw.fill(128, 0, raw.length);                                                                            // start neutral
  for (let f = 0; f < N; f++) for (let i = 0; i < W * H; i++) raw[f * frame + i] = ((i % W) * 4 + f * 10) & 255;
  const wm = new Uint8Array(frame).fill(128);
  let step = "writeFile";
  try {
    await ff.writeFile("st.yuv", raw);
    await ff.writeFile("st_wm.yuv", wm);
    step = "exec";
    const t0 = Date.now();
    await ff.exec(["-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", `${W}x${H}`, "-r", "5", "-i", "st.yuv",
                   "-stream_loop", "-1", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", `${W}x${H}`, "-i", "st_wm.yuv",
                   "-filter_complex", "[0:v]format=yuv420p[v];[v][1:v]blend=all_mode=grainmerge:shortest=1[out]",
                   "-map", "[out]", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "18", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "st.mp4"]);
    const ms = Date.now() - t0;
    step = "readFile";
    const out = await ff.readFile("st.mp4");
    step = "deleteFile";
    for (const f of ["st.yuv", "st_wm.yuv", "st.mp4"]) await ff.deleteFile(f);
    if (!(out instanceof Uint8Array) || out.length < 200 || String.fromCharCode(...out.subarray(4, 8)) !== "ftyp") throw new Error("output is not an MP4");
    return `ffmpeg.wasm OK: ${N} frames ${W}x${H} encoded with grainmerge in ${ms} ms, ${out.length} bytes`;
  } catch (e) {
    throw new Error(`self-test failed at ${step}: ${e && e.message || e}`);
  }
}
