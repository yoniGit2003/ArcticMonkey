<p align="center">
  <a name="logo"><img src="extension/icons/icon128.png" width="96" alt="Arctic Monkey icon"></a><br>
  <a name="wordmark"><img src="extension/popup/assets/wordmark.png" width="340" alt="ArcticMonkey"></a>
</p>

ArcticMonkey: one-click Panopto lecture downloads, straight to your computer. Each copy is
uniquely yours...

Proof of concept: a Panopto downloader that embeds an invisible, per-student forensic watermark
in every lecture it saves, so a leaked copy can be traced back to the account that downloaded it.

| folder | what |
|---|---|
| `extension/` | Manifest V3 Chrome extension (ffmpeg.wasm, runs entirely in the browser). See `extension/README.md`. |
| `core/` | Python reference implementation: the audio mark (`audio_watermark.py`), the detector (`detect.py`), roster lookup for IT (`roster_lookup.py`), the payload study for the audio mark (`step7_payload_study.py`: fingerprint size, error correction, strength); also the old video mark's reference code. |
| `legacy/video_mark/` | The old video mark's extension code and tests, removed from the extension (reference only). |
| `tests/` | Python/Node tests, including bit-exact JS-vs-Python checks and end-to-end runs through the shipped wasm core. |
| `tools/ffmpeg-vendor/` | Pins and copies the ffmpeg.wasm build into `extension/vendor/`. |

## Quick start

```
# load the extension: chrome://extensions -> Developer mode -> Load unpacked -> extension/
# trace a leaked file (IT):
python core\detect.py leaked.mp4
python core\roster_lookup.py roster.csv <fingerprint>
# tests (conda env arcticmonkey: Python 3.12 + ffmpeg, Node 18):
python tests\test_payload_match.py && python tests\test_audio_match.py && python tests\test_audio_pipeline.py
```


