// -----
// Build-time switches and the watermark parameters.
// To get the Debug panel back (identity override, ffmpeg self-test, per-piece log): set DEV = true below and reload the extension.
// -----

// DEV = false is the normal build: no Debug panel, no identity override, no self-test, no raw probe
// dump, and the popup shows only a neutral progress status ("Preparing your download…" / "Saving…"):
// the job log, the per-piece modes and the traceable-stretch summary never leave the offscreen document.
export const DEV = false;

// Watermark settings (see core/ and the tuning sweeps in the project notes):
//   alpha 30 / floor 0: the empty board stays untouched, textured tiles carry the payload;
//   survives crf 35 and half-size re-encodes on the test clip. Change here only.
//   Composite-mode pieces (screen share + camera inset) are copied unmarked: even alpha 10 was
//   visible in the inset (eye test 2026-12-02). Known limitation, see README.
export const WATERMARK = {
  key: 1234,            // must match core/detect.py --key
  alpha: 30,            // camera mode
  floor: 0.0,
  ref: 4.0,
  everyNth: 6,          // watermark 1 piece in 6
  minTiles: 0.15,       // camera piece with fewer textured tiles than this: copied (a weaker mark does not read)
  chunkSeconds: 10,
  preset: "ultrafast",  // measured: the only x264 preset that is not 2x slower in wasm
  crf: 18,
  // Parallel single-threaded ffmpeg.wasm workers for the marked pieces (measured: linear speed-up up
  // to the number of CPU cores; each worker holds ~150-300 MB). 0 = use the machine's core count.
  workers: 0,
  maxWorkers: 6,
};
