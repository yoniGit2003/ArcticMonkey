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
 * document in Chrome, Node in the tests): load, writeFile one second of a synthetic tone, encode
 * it to AAC (ADTS) like the audio pieces, decode that again, readFile, deleteFile.
 * Returns a one-line report; throws with the failing step on error.
 */
export async function selfTest(ff) {
  const RATE = 44100, pcm = new Int16Array(RATE * 2);
  for (let i = 0; i < RATE; i++) pcm[2 * i] = pcm[2 * i + 1] = Math.round(8000 * Math.sin(2 * Math.PI * 440 * i / RATE));
  let step = "writeFile";
  try {
    await ff.writeFile("st.pcm", new Uint8Array(pcm.buffer));
    step = "exec (encode)";
    const t0 = Date.now();
    await ff.exec(["-loglevel", "error", "-f", "s16le", "-ar", String(RATE), "-ac", "2", "-i", "st.pcm", "-c:a", "aac", "-b:a", "128k", "-f", "adts", "st.aac"]);
    step = "exec (decode)";
    await ff.exec(["-loglevel", "error", "-i", "st.aac", "-c:a", "pcm_s16le", "-f", "s16le", "st_out.pcm"]);
    const ms = Date.now() - t0;
    step = "readFile";
    const aac = await ff.readFile("st.aac"), out = await ff.readFile("st_out.pcm");
    step = "deleteFile";
    for (const f of ["st.pcm", "st.aac", "st_out.pcm"]) await ff.deleteFile(f);
    if (!(aac instanceof Uint8Array) || aac[0] !== 0xff || (aac[1] & 0xf0) !== 0xf0) throw new Error("encoder output is not AAC (ADTS)");
    if (out.length < pcm.byteLength) throw new Error(`decoded ${out.length} bytes, expected at least ${pcm.byteLength}`);
    return `ffmpeg.wasm OK: 1 s of audio encoded to AAC and decoded again in ${ms} ms (${aac.length} bytes)`;
  } catch (e) {
    throw new Error(`self-test failed at ${step}: ${e && e.message || e}`);
  }
}
