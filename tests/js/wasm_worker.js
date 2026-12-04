// One ffmpeg.wasm core in its own thread, like one worker of the extension's pool.
// loadThreadedCore() gives the same `ff` object as loadCore().ff, but exec really runs in
// parallel with the other cores (loadCore's cores share Node's main thread and take turns).
import { Worker, isMainThread, parentPort } from "node:worker_threads";
import { fileURLToPath } from "node:url";

if (!isMainThread) {
  const { loadCore } = await import("./wasm_core.js");
  const core = await loadCore();
  parentPort.postMessage({ ready: core.version });
  parentPort.on("message", async ({ id, op, args }) => {
    try {
      const value = await core.ff[op](...args);
      parentPort.postMessage({ id, value, execs: core.ff.execs }, value instanceof Uint8Array ? [value.buffer] : []);
    } catch (e) {
      parentPort.postMessage({ id, error: String(e && e.message || e) });
    }
  });
}

export async function loadThreadedCore() {
  const worker = new Worker(fileURLToPath(import.meta.url));
  const waiting = new Map();
  let next = 1;
  const ff = { execs: 0 };
  const version = await new Promise((res, rej) => { worker.once("message", (m) => res(m.ready)); worker.once("error", rej); });
  worker.on("message", ({ id, value, error, execs }) => {
    const w = waiting.get(id); waiting.delete(id);
    if (execs !== undefined) ff.execs = execs;
    if (error) w.rej(new Error(error)); else w.res(value);
  });
  const call = (op) => (...args) => new Promise((res, rej) => { waiting.set(next, { res, rej }); worker.postMessage({ id: next++, op, args }); });
  for (const op of ["writeFile", "readFile", "deleteFile", "exec", "restart"]) ff[op] = call(op);
  return { ff, version, close: () => worker.terminate() };
}
