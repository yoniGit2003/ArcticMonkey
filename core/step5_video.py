# -----
# Step 5: watermark a whole video, attack it the way a video site would, and read the ID back.
# For each attack we compare: how many single frames could give the ID on their own,
# versus adding up the scores of ALL frames.
# -----
import cv2
from pathlib import Path
from video_tools import watermark_video, read_video, reencode

PROJECT = Path(__file__).resolve().parent.parent
KEY = 1234
ALPHA = 10.0
STUDENT_ID = 208123456

src = PROJECT / "test_media" / "lecture_clip.mp4"
out_dir = PROJECT / "output"
wm_path = out_dir / "step5_watermarked.mp4"

cap = cv2.VideoCapture(str(src))
size = (int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)), int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT)))
cap.release()

print("Watermarking...")
n = watermark_video(src, wm_path, STUDENT_ID, KEY, ALPHA)
print(f"Done: {n} frames -> {wm_path.name}\n")

attacks = {
    "as saved (crf 18)":      None,
    "re-encode crf 23":       dict(crf=23),
    "re-encode crf 28":       dict(crf=28),
    "re-encode crf 35":       dict(crf=35),
    "half size + crf 28":     dict(crf=28, scale=0.5),
}

print(f"{'attack':<22}{'single frames OK':>18}   all frames together")
for name, params in attacks.items():
    path = wm_path
    if params is not None:
        path = out_dir / "step5_attacked.mp4"
        reencode(wm_path, path, **params)
    student, total, used, alone_ok = read_video(path, KEY, size=size,every=25)
    result = f"ID {student}" if student is not None else "unreadable"
    print(f"{name:<22}{f'{alone_ok}/{used}':>18}   {result}")

student, *_ = read_video(src, KEY, size=size,every=25)
print(f"\nOriginal video (no watermark) -> {student if student is not None else 'unreadable'}")