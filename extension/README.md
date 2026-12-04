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

**The job log and the finished line.** The log says whether the audio could be marked
(`audio mark on: 1 dB, 44100 Hz stereo, 75 pieces of 95 s`) and the finished line sums it up:
`finished: 657 MB in 310 s; audio mark: marked, 1 dB, whole lecture (75 pieces, 74 joins: ...)`.
A lecture whose audio cannot be marked is downloaded as it is and the log says
`audio mark: NOT MARKED: <reason>. THIS DOWNLOAD CARRIES NO WATERMARK`.
**Dev build only:** with `DEV = false` the service worker strips the log, the summary and the
stage detail before anything reaches `chrome.storage.session` or the popup; students see one bar
with "Preparing your download…" / "Saving…". IT reads the log from a dev build (Debug panel → Log).

### Output path (why pieces + fragmented MP4)

A lecture (~700 MB, up to 2 GB) does not fit ffmpeg.wasm's in-memory file system, so the job
never holds the whole video. Stage 1 fetches the stream into an OPFS MP4 (byte copy for the
podcast; for HLS, ~10 s groups remuxed to fMP4). Stage 2 (`lib/pipeline.js`) reads that file by
byte ranges using its own `moov` sample tables (`lib/mp4.js`):

- **the video is copied and never touches ffmpeg**: it is cut at keyframes into ~10 s pieces and
  JS writes `moof+mdat` straight from the source bytes, so cuts are sample-exact and there are no
  seek/`-copyts` semantics to trust;
- **the audio carries the mark**: the AAC track is decoded, watermarked at 1 dB
  (`lib/audiomark.js`, bit-exact with `core/audio_watermark.py`) and encoded again in 95 s pieces
  on the worker pool (`lib/audio_pipeline.js`), then interleaved with the video pieces. Each
  piece is encoded with a few frames of its neighbours on both sides and joined on a frame where
  both encodes used the same AAC window, so there are no clicks or gaps; the new track starts
  half a frame late (encoding on the source's own frame grid erases half of the mark) and its
  edit list hides that, so sound and picture stay in sync to the sample.

The ffmpeg.wasm core dies after about 150 `exec` calls, so each worker is restarted after 50.
`tests/test_audio_pipeline.py` and `tests/test_full_lecture.py` run all this with the **same
wasm core** the extension ships (`tests/js/wasm_core.js`). `unlimitedStorage` lifts the OPFS
quota; the final `File` is disk-backed, so the blob URL handed to `chrome.downloads` is not
loaded into memory.
Watermark parameters live in `lib/config.js` (`WATERMARK`).

### The mark

The audio mark is the only mark. It is in the whole lecture whatever the picture shows and
survives AAC/MP3 down to 64 kbit/s, resampling, mono, volume changes, cutting the start and
keeping only a middle part (`output/audio6a/results.txt`). A lecture whose audio cannot be
marked (no audio track, not AAC-LC mono/stereo, irregular frames) is downloaded unmarked.
The old video mark (grain overlay in camera-mode pieces) was removed on 2026-12-04; its code is
kept in `legacy/video_mark/` for reference.

Speed (Node, one thread per worker as in Chrome, 4 cores): 20 minutes of lecture take 60 s with
1 worker, 33 s with 2, 23 s with 4 (`WATERMARK.workers`); the watermark maths itself runs on
the offscreen document's own thread (about 10 s of those).
`tests/test_fmp4_glue.py` reproduces this with desktop ffmpeg and checks the result is one
continuous video. 
| `lib/prng.js` | xoshiro128** seeded by splitmix32; stream 0 = ±1 pattern, stream 1 = owner shuffle (used by the audio mark). Mirrors `core/prng.py`. |
| `lib/audiomark.js` | The audio embedder: blocks of 95 s, noise floor measured per block (no whole-file pass), own FFT/log/exp so the samples equal Python's exactly. |
| `lib/audio_pipeline.js` | Audio in pieces: decode (fMP4 slice, 1 frame pre-roll) → mark → AAC encode with 12/6 frames of overlap → join on a frame where both encodes used the same window; half-frame shift + edit list keep A/V sync. |
| `package.json` | `"type": "module"` so Node can import `lib/*.js` in the match tests. |

## Tests

```
python tests\test_payload_match.py     # Node vs Python: normalisation, fingerprint, 112 payload bits, round-trip
python tests\test_fmp4_glue.py         # desktop ffmpeg + lib/mp4.js: grouped remux glues into one continuous MP4
node tests\js\hls_check.js             # lib/hls.js parser cases
python tests\test_full_lecture.py      # the real 2 h lecture on one worker: packets, decode, sync, detector; unmarkable audio -> unmarked copy
python tests\test_audio_match.py       # Node vs Python: the audio embedder, sample for sample (10 cases)
python tests\test_audio_pipeline.py    # audio mark end to end with the shipped wasm core: joins, A/V sync, video untouched, detect.py
```
