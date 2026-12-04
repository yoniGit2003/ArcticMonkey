# Arctic Monkey – Chrome extension

Official, disclosed university downloader for Panopto. Each download is personalized with the
forensic watermark from `core/`: the payload is a 30-bit SHA-256 fingerprint of the signed-in
username (`Panopto.user.userKey`, else the local part of `Panopto.user.email`; trimmed,
lowercased, `DOMAIN\` and `@domain` stripped) + CRC-32 + Hamming(7,4) = 112 bits.
`core/detect.py` reports the fingerprint; `core/roster_lookup.py roster.csv <fingerprint>` maps it
to a username and e-mail and warns about roster collisions.

Session rule: the extension never stores, logs or displays cookies or tokens. Requests to Panopto
ride on the browser's own session (`credentials: "include"`); nothing is copied out of it.

## Load in Chrome (developer mode)

1. `chrome://extensions` → enable **Developer mode** (top right).
2. **Load unpacked** → pick this `extension/` folder.
3. Open a Panopto lecture (`https://<school>.panopto.com/Panopto/Pages/Viewer.aspx?id=...`
   or the `.panopto.eu` equivalent) and click the extension icon.
4. After editing files: click the reload arrow on the extension card, then reload the Panopto tab.

## Layout

| path | role |
|---|---|
| `manifest.json` | MV3 manifest. CSP allows `wasm-unsafe-eval` for ffmpeg.wasm; COOP/COEP for `SharedArrayBuffer`. |

### CSP constraints (MV3)

`extension_pages` may only contain `'self'`, `'none'` and `'wasm-unsafe-eval'` (no `blob:`,
no `data:`, no remote hosts, no `unsafe-eval`). Workers therefore inherit `script-src 'self'`:
ffmpeg.wasm must be loaded from **bundled files**, never blob URLs or a CDN:

```js
await ffmpeg.load({
  classWorkerURL: chrome.runtime.getURL("vendor/ffmpeg/worker.js"),
  coreURL:        chrome.runtime.getURL("vendor/ffmpeg/ffmpeg-core.js"),
  wasmURL:        chrome.runtime.getURL("vendor/ffmpeg/ffmpeg-core.wasm"),
  workerURL:      chrome.runtime.getURL("vendor/ffmpeg/ffmpeg-core.worker.js"), // core-mt only
});
```

Do not use `@ffmpeg/util`'s `toBlobURL` (it creates `blob:` URLs, which the CSP blocks).
| `popup/` | Notice + identity + 30-bit ID (+ download button from phase 3). |
| `content/viewer.js` | Isolated-world scrape of the viewer DOM (user name, delivery id). |
| `lib/payload.js` | username → normalise → SHA-256 → 30-bit fingerprint → 112 payload bits (CRC-32, Hamming 7/4). Mirrors `core/payload.py`. |
| `lib/identity.js` | `Panopto.user.{userKey,email}` → username + fingerprint, or an error (never guesses). |
| `lib/config.js` | `DEV` flag: debug panel + identity override; set `false` for a release build. |
| `background.js` | Service worker: injects the content script on demand, fetches the stream list through it, starts/cancels the job in the offscreen document, keeps job state in `chrome.storage.session`, badge %, hands the finished file to `chrome.downloads`. |
| `offscreen/` | The job runner and the download queue (no UI). Hosts the ffmpeg.wasm workers, writes the output to OPFS, survives the popup closing and service-worker restarts. |
| `lib/hls.js` | m3u8 parsing (master/media, fMP4 `EXT-X-MAP`, AES-128, discontinuities), ~10 s grouping. |
| `lib/mp4.js` | Box-level glue for fragmented MP4: init from the first piece, fragments from all, `mfhd` renumbering. |
| `lib/ffmpeg_runner.js` | ffmpeg.wasm wrapper: `probe`, `remuxCopy` (TS group → fMP4, `-copyts -itsoffset … delay_moov+frag_discont`). |
| `vendor/ffmpeg/` | `@ffmpeg/ffmpeg` + single-threaded `@ffmpeg/core` (ESM). Regenerate with `tools/ffmpeg-vendor/copy.mjs`; never edit. |

### Streams and hosts

The Stream dropdown lists Panopto's **podcast** first and by default as "Full lecture
(recommended)": the composited video (camera + screen with Panopto's own picture-in-picture
switching), served as a plain MP4 (`.panobf1` is an ordinary `ftyp isom` file) from a CloudFront
distribution with a signed URL. Raw streams follow with plain labels ("Classroom camera only",
"Computer screen only", "Second camera", "Extra video N"); every stream gets the same watermark. `d2hpwsdp0ihr0w.cloudfront.net` (TAU's
distribution) is in `host_permissions`; any other `*.cloudfront.net` host is requested for
exactly that host when Download is clicked (`optional_host_permissions`).

### Job flow

popup → `am:streams` → service worker → content script (page origin) → `DeliveryInfo.aspx` →
stream list in the popup → **Download** → `am:start` → offscreen document queues the job →
`am:started` / `am:progress` (badge shows %) → `am:finished` with a `blob:` URL of the OPFS file →
`chrome.downloads.download` into the Downloads folder → `am:cleanup` deletes the OPFS file.
The popup can be closed at any time; reopening it shows the current state.

**Queue.** Download on another lecture while a job runs adds it to a queue (the button reads
"Add to the download queue"); the popup lists the queue with a Remove button per entry and the
finished/failed jobs of the session under "Earlier". One job encodes at a time; the next starts
when the current one finishes, fails or is cancelled. The queue (with the stream URLs) lives in
the offscreen document's memory, which survives service-worker restarts and popup closing (not an
extension reload); the service worker mirrors only titles/filenames into `chrome.storage.session`
for the popup. A job that waited more than 30 s asks the lecture tab for a fresh stream URL
(signed URLs age); if the tab is gone it uses the URL it was queued with. The same lecture and
stream cannot be queued twice.

**Per-piece log and the finished line.** Every checked piece logs its time, mode and whether it
carries a mark (`piece 7/260 @ 1:00: camera mode, marked (31% of tiles)` /
`… composite mode, copied, no mark (screen share)`), and the finished line sums it up for IT:
`finished: 391 MB in 401 s; 29 of 44 checked pieces carry a mark (30 camera mode, 14 composite
mode = no mark); traceable 38:10 of 52:00: 0:00-10:50, 15:30-52:00; unmarked: 10:50-15:30`.
A stretch runs from one checked piece to the next, so its edges are ±1 min at 1-in-6.
**Dev build only:** with `DEV = false` the service worker strips the log, the summary and the
stage detail before anything reaches `chrome.storage.session` or the popup; students see one bar
with "Preparing your download…" / "Saving…". The unmarked stretches would otherwise tell them
exactly what is safe to leak. IT reads the log from a dev build (Debug panel → Log).

### Output path (why pieces + fragmented MP4)

A lecture (~700 MB, up to 2 GB) does not fit ffmpeg.wasm's in-memory file system, so the job
never holds the whole video. Stage 1 fetches the stream into an OPFS MP4 (byte copy for the
podcast; for HLS, ~10 s groups remuxed to fMP4). Stage 2 (`lib/pipeline.js`) reads that file by
byte ranges using its own `moov` sample tables (`lib/mp4.js`):

- the video is cut at keyframes into ~10 s pieces; every Nth piece is watermarked;
- **copied pieces never touch ffmpeg**: JS writes `moof+mdat` straight from the source bytes
  (video and audio), so cuts are sample-exact and there are no seek/`-copyts` semantics to trust;
- **watermarked pieces** are handed to ffmpeg.wasm as a 0-based, video-only fMP4; ffmpeg samples
  a few gray frames (masking), the JS embedder makes the overlay, ffmpeg re-encodes with
  `blend=grainmerge` (same trick as `core/partial_video.py`), and the fragments are rebased into
  the source timeline: the encoder's frames take the source piece's dts slots, keep their pts,
  reference stsd entry #2 (the encoder's SPS/PPS; entry #1 is the source's) and carry in-band
  SPS/PPS too; x264's B-frame delay is capped at the source's so decoders never resize their
  reorder buffer at a boundary.

The encoder's SPS/PPS get an id the source does not use (x264 `sps-id`): decoders keep parameter
sets by id, and with both at id 0 the encoder's in-band sets overwrote the source's, so copied
pieces of a High-profile source decoded as garbage after the first marked piece (Panopto's Main
profile streams happened to survive it). The init segment is written first: the encoder's sample entry (SPS/PPS, which depend only on the
settings and the source geometry) comes from a 2-frame probe encode of the first piece and is
asserted equal to the first real encode; a lecture may never produce a marked piece at all.
`tests/test_phase4_pipeline.py` runs this on the test clip with the **same wasm core** the
extension ships (`tests/js/wasm_core.js`) and checks frame counts, a clean decode and
`detect.py` before and after a crf-28 re-encode. `tests/test_switching.py` runs the
camera → screen share → camera clip (`test_media/switching_clip.mp4`, synthetic: lecture clip
0–60 s, composite clip, lecture clip 60–120 s) and checks the per-piece modes and that the
detector finds the fingerprint in the camera stretches on both sides of the share and nowhere in
the share itself. `unlimitedStorage` lifts the OPFS quota; the final
`File` is disk-backed, so the blob URL handed to `chrome.downloads` is not loaded into memory.
Watermark parameters live in `lib/config.js` (`WATERMARK`).

### Masking (where the grain may go) — `lib/masking.js`, mirrors `core/masking.py`

Measured on real Panopto content, two kinds of lecture need two rules, chosen per piece:

- **camera mode** (a camera filming the room): spatial rule — a tile gets full strength when its
  pixel std ≥ 4 in every sampled frame and all 8 neighbours qualify too; flat tiles (the board) get
  nothing (floor 0). The payload rides on wall texture and the whiteboard frame.
- **composite mode** (screen share + camera inset, Panopto's podcast layout; ≥ 40 % of tiles
  perfectly static): **no mark; the piece is copied untouched.** Slide graphics (sharp but
  static) cannot hide grain and a crf-35 re-encode wipes it anyway; the only live region is the
  small, smoothed camera inset, and the eye test (2026-12-02, `output/composite_wm10|15|20_*`)
  showed grain there even at alpha 10, where only an un-re-encoded copy still reads. The
  temporal rule (`strengthMap` mode "composite") is kept for experiments but the pipeline does
  not use its result.
- A camera-mode piece with too little texture (under 15 % of tiles, `minTiles`: black frame, a
  layout transition, a bare board filling the frame) is copied too: measured on the podcast, a
  12 %-tile piece embeds a mark the detector cannot read from its 8 s window, 17 % and up reads,
  so the encode would buy nothing. The log says `too little texture`. A piece
  with irregular frame timing (a timestamp gap) cannot be re-encoded into the source's time slots
  and is copied; the check moves to the next piece. Every such decision is in the log.

**The audio mark is the main mark (phase 6).** The video mark cannot be hidden in screen-share
stretches, so it is now off by default (`WATERMARK.video`, code kept). Instead the AAC track of
every download is decoded, watermarked at 1 dB (`lib/audiomark.js`, bit-exact with
`core/audio_watermark.py`) and encoded again, in 95 s pieces on the worker pool
(`lib/audio_pipeline.js`); the video is copied byte for byte. The mark is in the whole lecture
whatever the picture shows and survives AAC/MP3 down to 64 kbit/s, resampling, mono, volume
changes and cutting the start or keeping only a middle part (`output/audio6a/results.txt`).
If a lecture's audio cannot be marked (no audio track, not AAC-LC mono/stereo, irregular
frames) the audio is copied and, with `WATERMARK.videoFallback`, the video mark is used instead;
the job log says which.

Speed (`tests/js` measurements, single-threaded wasm): x264 `ultrafast` ≈ 13–19 fps at 720p and
is the only preset that is not ≥ 2× slower; the lever is the worker pool (`WATERMARK.workers`),
which scales linearly with CPU cores.
`tests/test_fmp4_glue.py` reproduces this with desktop ffmpeg and checks the result is one
continuous video. Phase 4 re-encodes every Nth group with the watermark overlay instead of copying it.
| `lib/prng.js` | xoshiro128** seeded by splitmix32; stream 0 = ±1 pattern, stream 1 = owner shuffle. Mirrors `core/prng.py`. |
| `lib/dct8.js` | 8×8 orthonormal IDCT as fixed-order multiply-adds with shared literal constants. Mirrors `core/dct8.py`. |
| `lib/audiomark.js` | The audio embedder: blocks of 95 s, noise floor measured per block (no whole-file pass), own FFT/log/exp so the samples equal Python's exactly. |
| `lib/audio_pipeline.js` | Audio in pieces: decode (fMP4 slice, 1 frame pre-roll) → mark → AAC encode with 12/6 frames of overlap → join on a frame where both encodes used the same window; half-frame shift + edit list keep A/V sync. |
| `lib/embedder.js` | `makeWatermarkImage(W,H,identity,key,alpha,strength)` + `overlayToYuv420` — byte-identical to `core/fast_video.py` + `write_watermark_file`. |
| `package.json` | `"type": "module"` so Node can import `lib/*.js` in the match tests. |

## Tests

```
python tests\test_payload_match.py     # Node vs Python: normalisation, fingerprint, 112 payload bits, round-trip
python tests\test_overlay_match.py     # Node vs Python: PRNG, owners, full overlay doubles + yuv bytes
python tests\test_fmp4_glue.py         # desktop ffmpeg + lib/mp4.js: grouped remux glues into one continuous MP4
node tests\js\hls_check.js             # lib/hls.js parser cases
python tests\test_phase4_pipeline.py   # full watermark pipeline on the test clip with the shipped wasm core + detect.py
python tests\test_phase4_podcast.py    # same over the real 2 h podcast file (copy path at scale)
python tests\test_switching.py         # camera -> screen share -> camera clip: per-piece modes, marks on both sides only
python tests\test_audio_match.py       # Node vs Python: the audio embedder, sample for sample (10 cases)
python tests\test_audio_pipeline.py    # audio mark end to end with the shipped wasm core: joins, A/V sync, video untouched, detect.py
```
