# The old video mark (not used)

Until commit `a390b8c` the extension could also hide the fingerprint in the picture: every Nth
~10 s piece was re-encoded with a grain overlay (camera mode only). It was removed from the
extension on 2026-12-04: the audio mark is the only mark.

Why it went: the overlay cannot be hidden in screen-share stretches (visible in the camera inset
even at the weakest strength that survives a re-encode), so screen-only lectures carried nothing.
The audio mark covers every lecture from start to end.

What is here, as it was at `a390b8c`, for reference only (the imports are not kept working):

| file | was |
|---|---|
| `lib/pipeline.js` | `extension/lib/pipeline.js` with both marks (piece selection, x264 re-encode, SPS/PPS handling) |
| `lib/embedder.js`, `lib/dct8.js`, `lib/masking.js` | overlay maker (bit-exact with `core/fast_video.py`), IDCT, camera/composite masking |
| `tests/test_phase4_pipeline.py`, `tests/test_switching.py`, `tests/test_overlay_match.py` | their tests |
| `tests/js/overlay_cli.js`, `tests/js/piece_probe.mjs` | Node helpers for those tests |

To run any of it, check out `a390b8c`. The Python reference of the video mark (`core/fast_video.py`,
`core/masking.py`, `core/detector.py`, ...) is still in `core/`, and `core/detect.py` can still read
a video mark from a file downloaded with an old build.
