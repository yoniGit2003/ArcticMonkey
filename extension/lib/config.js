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
// The AUDIO MARK is the only mark (core/audio_watermark.py): every 172 Hz x 93 ms tile of the
//   1-8 kHz band is made up to `audioDepth` dB louder or quieter. Ear test 2026-12-03 (headphones,
//   loud and quiet stretch): nothing audible at 0.5, 1 or 2 dB; 1 dB chosen. It is in the whole
//   lecture whatever the picture shows, and survives AAC/MP3 down to 64 kbit/s, resampling, mono,
//   volume changes and cutting. Only the audio is re-encoded (AAC, `audioBitrate` kbit/s); the
//   video is copied.
//   A lecture whose audio cannot be marked (no audio track, or not plain AAC-LC) is downloaded
//   unmarked; the job log (dev build) says so.
export const WATERMARK = {
  key: 1234,            // must match core/detect.py --key
  audio: true,
  audioDepth: 1.0,      // dB
  audioBitrate: 128,    // kbit/s of the re-encoded AAC track
  chunkSeconds: 10,     // size of the copied video pieces
  // Parallel single-threaded ffmpeg.wasm workers (audio pieces). Measured: 2.6x faster with 4 workers
  // on 4 cores; each worker holds ~150-300 MB. 0 = use the machine's core count.
  workers: 0,
  maxWorkers: 6,
};
