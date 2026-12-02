<p align="center">
  <img src="extension/icons/icon128.png" width="96" alt="Arctic Monkey icon"><br>
  <img src="extension/popup/assets/wordmark.png" width="340" alt="ArcticMonkey">
</p>

Forensic watermarking for university lecture videos, and a Chrome extension that downloads
Panopto lectures with the signed-in student's mark embedded.

Every download is personalized: a 30-bit fingerprint of the student's username (SHA-256, plus
CRC-32 and Hamming(7,4) = 112 bits) is spread over the video as an invisible DCT-domain pattern,
in about one 10-second piece out of six, only where the picture has texture to hide it. A leaked
copy can be traced back to the account that downloaded it, also after a re-encode; the student is
told so in the popup. Screen-share stretches carry no mark (documented limitation).

| folder | what |
|---|---|
| `extension/` | Manifest V3 Chrome extension (ffmpeg.wasm, runs entirely in the browser). See `extension/README.md`. |
| `core/` | Python reference implementation: embedder, perceptual masking, detector (`detect.py`), roster lookup for IT (`roster_lookup.py`). |
| `tests/` | Python/Node tests, including bit-exact JS-vs-Python checks and end-to-end runs through the shipped wasm core. |
| `tools/ffmpeg-vendor/` | Pins and copies the ffmpeg.wasm build into `extension/vendor/`. |

## Quick start

```
# load the extension: chrome://extensions -> Developer mode -> Load unpacked -> extension/
# trace a leaked file (IT):
python core\detect.py leaked.mp4
python core\roster_lookup.py roster.csv <fingerprint>
# tests (conda env arcticmonkey: Python 3.12 + ffmpeg, Node 18):
python tests\test_payload_match.py && python tests\test_overlay_match.py && python tests\test_phase4_pipeline.py
```

Test media, rendered outputs and rosters are not in the repository.
