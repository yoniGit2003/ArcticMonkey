# -----
# Step 5d: perceptual masking. Same partial watermarking as 5c, but the strength now follows
# the picture: up to ALPHA in busy tiles, down to FLOOR x ALPHA on flat areas (the empty board).
# We compare two floors against the plain (unmasked) watermark at ALPHA 5.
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
STUDENT_ID = "tsitseluk1"                      # hashed to a 30-bit fingerprint (112-bit payload)
CHUNK_SECONDS = 10
EVERY_NTH = 6

src = PROJECT / "test_media" / "lecture_clip.mp4"
out_dir = PROJECT / "output"

cap = cv2.VideoCapture(str(src))
size = (int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)), int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT)))
seconds = cap.get(cv2.CAP_PROP_FRAME_COUNT) / cap.get(cv2.CAP_PROP_FPS)
cap.release()

versions = {
    "plain":                   dict(alpha=5.0, masked=False, floor=1.0),    # 5 everywhere
    "masked_floor25":          dict(alpha=20.0, masked=True, floor=0.25),   # 20 busy, 5 flat
    "masked_floor35":          dict(alpha=20.0, masked=True, floor=0.35),   # 20 busy, 7 flat
}
attacks = {
    "re-encode crf 28":       dict(crf=28),
    "re-encode crf 35":       dict(crf=35),
    "half size + crf 28":     dict(crf=28, scale=0.5),
}

for vname, settings in versions.items():
    wm_path = out_dir / f"step5d_{vname}.mp4"
    t0 = time.time()
    marked, total = watermark_video_partial(src, wm_path, STUDENT_ID, KEY, settings["alpha"], *size,
                                            chunk_seconds=CHUNK_SECONDS, every_nth=EVERY_NTH,
                                            masked=settings["masked"], floor=settings["floor"])
    took = time.time() - t0
    print(f"\n{vname}: {marked} of {total} chunks in {took:.1f} s "
          f"(3-hour lecture: ~{took * 10800 / seconds / 60:.1f} min)  ->  {wm_path.name}")

    for aname, params in attacks.items():
        reencode(wm_path, out_dir / "step5d_attacked.mp4", **params)
        found = find_id(out_dir / "step5d_attacked.mp4", KEY, size=size)
        ids = dict(Counter(s for s, _ in found))
        print(f"   {aname:<20}  {ids if ids else 'unreadable'}")