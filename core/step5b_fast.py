# -----
# Step 5b: the fast version. Same watermark, but computed once and added to every frame by ffmpeg.
# We time it, then run the same attacks as step 5 (checking one frame per second).
# -----
import time
import cv2
from pathlib import Path
from fast_video import watermark_video_fast
from video_tools import read_video, reencode

PROJECT = Path(__file__).resolve().parent.parent
KEY = 1234
ALPHA = 5.0
STUDENT_ID = 208123456

src = PROJECT / "test_media" / "lecture_clip.mp4"
out_dir = PROJECT / "output"
wm_path = out_dir / f"step5b_watermarked_alpha{ALPHA:g}.mp4"

cap = cv2.VideoCapture(str(src))
size = (int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)), int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT)))
n_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
fps = cap.get(cv2.CAP_PROP_FPS)
cap.release()

print(f"Watermarking {n_frames} frames ({n_frames / fps:.0f} s of video)...")
t0 = time.time()
watermark_video_fast(src, wm_path, STUDENT_ID, KEY, ALPHA, *size)
took = time.time() - t0
print(f"Took {took:.1f} s  ->  a 2-hour lecture would take about {took * 7200 / (n_frames / fps) / 60:.0f} min\n")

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
        path = out_dir / "step5b_attacked.mp4"
        reencode(wm_path, path, **params)
    student, total, used, alone_ok = read_video(path, KEY, size=size, every=25)
    result = f"ID {student}" if student is not None else "unreadable"
    print(f"{name:<22}{f'{alone_ok}/{used}':>18}   {result}")

student, *_ = read_video(src, KEY, size=size, every=25)
print(f"\nOriginal video (no watermark) -> {student if student is not None else 'unreadable'}")