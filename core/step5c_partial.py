# -----
# Step 5c: partial watermarking. Only 1 chunk out of every 6 is re-encoded, the rest is copied.
# We time it, then attack the result and run the window detector.
# -----
import time
from collections import Counter
from pathlib import Path

import cv2

from partial_video import watermark_video_partial
from detector import find_id
from video_tools import reencode

PROJECT = Path(__file__).resolve().parent.parent
KEY = 1234
ALPHA = 5.0
STUDENT_ID = 208123456
CHUNK_SECONDS = 10
EVERY_NTH = 12

src = PROJECT / "test_media" / "lecture_clip.mp4"
out_dir = PROJECT / "output"
wm_path = out_dir / f"step5c_partial_alpha{ALPHA:g}.mp4"

cap = cv2.VideoCapture(str(src))
size = (int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)), int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT)))
seconds = cap.get(cv2.CAP_PROP_FRAME_COUNT) / cap.get(cv2.CAP_PROP_FPS)
cap.release()

t0 = time.time()
marked, total = watermark_video_partial(src, wm_path, STUDENT_ID, KEY, ALPHA, *size,
                                        chunk_seconds=CHUNK_SECONDS, every_nth=EVERY_NTH)
took = time.time() - t0
print(f"Watermarked {marked} of {total} chunks in {took:.1f} s "
      f"->  a 3-hour lecture would take about {took * 10800 / seconds / 60:.1f} min\n")

attacks = {
    "as saved":               None,
    "re-encode crf 23":       dict(crf=23),
    "re-encode crf 28":       dict(crf=28),
    "re-encode crf 35":       dict(crf=35),
    "half size + crf 28":     dict(crf=28, scale=0.5),
}

print(f"{'attack':<22}  result")
for name, params in attacks.items():
    path = wm_path
    if params is not None:
        path = out_dir / "step5c_attacked.mp4"
        reencode(wm_path, path, **params)
    found = find_id(path, KEY, size=size)
    if found:
        ids = Counter(s for s, _ in found)
        first = min(t for _, t in found)
        print(f"{name:<22}  {dict(ids)}  (first found at {first:.0f} s)")
    else:
        print(f"{name:<22}  unreadable")

print(f"\nOriginal video (no watermark) -> {find_id(src, KEY, size=size) or 'unreadable'}")