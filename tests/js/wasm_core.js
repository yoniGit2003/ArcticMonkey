// The ffmpeg.wasm core EXACTLY as the extension ships it: extension/vendor/ffmpeg/ffmpeg-core.js
// (ESM) + ffmpeg-core.wasm, loaded in Node without the browser worker wrapper. The offline tests
// therefore exercise the same binary and the same files the offscreen document loads.
// Also exports an `ff` adapter with the same methods as lib/ffmpeg_runner.js Runner.
import { dirname, join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const VENDOR_DIR = join(here, "..", "..", "extension", "vendor", "ffmpeg");

/** Resolves to { exec(args) -> {ret, logs}, FS, version, ff } */
export async function loadCore() {
  const coreUrl = pathToFileURL(join(VENDOR_DIR, "ffmpeg-core.js")).href;
  const { default: createFFmpegCore } = await import(coreUrl);
  const logs = [];
  let core = null;
  const start = async () => {
    core = await createFFmpegCore({
      // the same locateFile hack @ffmpeg/ffmpeg's worker uses: wasmURL encoded after '#'
      mainScriptUrlOrBlob: join(VENDOR_DIR, "ffmpeg-core.js") + "#" + Buffer.from(JSON.stringify({ wasmURL: join(VENDOR_DIR, "ffmpeg-core.wasm"), workerURL: "" })).toString("base64"),
    });
    core.setLogger(({ message }) => { if (logs.length < 5000) logs.push(message); });
  };
  await start();
  const exec = (args) => {
    logs.length = 0;
    core.setTimeout(-1);
    core.exec(...args);
    const ret = core.ret;
    core.reset();
    return { ret, logs: [...logs] };
  };
  const version = exec(["-version"]).logs[0] || "";
  // Runner-compatible adapter (what lib/pipeline.js expects)
  const ff = {
    execs: 0,
    writeFile: async (n, d) => core.FS.writeFile(n, d),
    readFile: async (n) => core.FS.readFile(n),
    deleteFile: async (n) => core.FS.unlink(n),
    exec: async (args) => { ff.execs++; const r = exec(args); if (r.ret !== 0) throw new Error(`ffmpeg exited ${r.ret}:\n` + r.logs.filter((l) => /error|invalid|fail|not |unable/i.test(l)).slice(-10).join("\n")); return r.logs; },
    restart: async () => { await start(); ff.execs = 0; },     // like Runner.restart(): a fresh core
  };
  return { exec, get FS() { return core.FS; }, version, ff };
}
