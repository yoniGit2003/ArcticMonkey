// -----
// Build-time switches and the watermark parameters.
// To get the Debug panel back (identity override, ffmpeg self-test, per-piece log): set DEV = true below and reload the extension.
// -----

// DEV = false is the normal build: no Debug panel, no identity override, no self-test, no raw probe
// dump, and the popup shows only a neutral progress status ("Preparing your download…" / "Saving…"):
// the job log, the per-piece detail and the mark summary never leave the offscreen document.
export const DEV = false;

// Watermark settings. Change here only.
//
// AUDIO MARK (the main one, core/audio_watermark.py): every 172 Hz x 93 ms tile of the 1-8 kHz band
//   is made up to `audioDepth` dB louder or quieter. Ear test 2026-12-03 (headphones, loud and quiet
//   stretch): nothing audible at 0.5, 1 or 2 dB; 1 dB chosen. It is in the whole lecture whatever
//   the picture shows, and survives AAC/MP3 down to 64 kbit/s, resampling, mono, volume changes
//   and cutting. Only the audio is re-encoded (AAC, `audioBitrate` kbit/s); the video is copied.
//
// VIDEO MARK (off by default, code kept): alpha 30 / floor 0: the empty board stays untouched,
//   textured tiles carry the payload; survives crf 35 and half-size re-encodes on the test clip.
//   Composite-mode pieces (screen share + camera inset) are copied unmarked: even alpha 10 was
//   visible in the inset (eye test 2026-12-02). `video: true` adds it to every download;
//   `videoFallback` uses it only when a lecture's audio cannot be marked (no audio track, or not
//   plain AAC-LC), so that no download leaves without any mark.
export const WATERMARK = {
  key: 1234,            // must match core/detect.py --key
  audio: true,
  audioDepth: 1.0,      // dB
  audioBitrate: 128,    // kbit/s of the re-encoded AAC track
  video: false,
  videoFallback: true,
  alpha: 30,            // video mark, camera mode
  floor: 0.0,
  ref: 4.0,
  everyNth: 6,          // video mark: 1 piece in 6
  minTiles: 0.15,       // camera piece with fewer textured tiles than this: copied (a weaker mark does not read)
  chunkSeconds: 10,
  preset: "ultrafast",  // measured: the only x264 preset that is not 2x slower in wasm
  crf: 18,
  // Parallel single-threaded ffmpeg.wasm workers (audio pieces, marked video pieces). Measured: linear
  // speed-up up to the number of CPU cores; each worker holds ~150-300 MB. 0 = use the machine's core count.
  workers: 0,
  maxWorkers: 6,
};
