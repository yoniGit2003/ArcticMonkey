# -----
# Video versions of embed / detect.
#
# Embedding: read the video frame by frame, hide the same 70 bits in the brightness (Y)
# of every frame, keep the colors as they were, and write a new mp4 (with the original audio).
#
# Detecting: read every frame, get 70 scores per frame, and ADD them up over all frames.
# The watermark is the same in every frame so it keeps adding up, while the codec damage
# changes from frame to frame and partly cancels.
# -----
import shutil
import subprocess
import sys
from pathlib import Path

import cv2
import numpy as np

from watermark import embed_bits, detect_bits
from payload import make_payload, read_payload, PAYLOAD_BITS


def find_ffmpeg():
    """Find ffmpeg: on the PATH, or inside the conda environment PyCharm is using."""
    found = shutil.which("ffmpeg")
    if found:
        return found
    env = Path(sys.executable).parent
    for candidate in [env / "Library" / "bin" / "ffmpeg.exe", env / "bin" / "ffmpeg"]:
        if candidate.exists():
            return str(candidate)
    raise FileNotFoundError("ffmpeg not found. Is the arcticmonkey environment selected?")


FFMPEG = find_ffmpeg()


def watermark_video(in_path, out_path, student_id, key, alpha):
    """Hide the student ID in every frame of a video. Returns the number of frames written."""
    cap = cv2.VideoCapture(str(in_path))
    fps = cap.get(cv2.CAP_PROP_FPS)
    W = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    H = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    bits = make_payload(student_id)

    # ffmpeg receives our raw frames through a "pipe" and encodes them into an mp4.
    # It also copies the audio track from the original file (if there is one).
    cmd = [FFMPEG, "-y", "-loglevel", "error",
           "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{W}x{H}", "-r", str(fps), "-i", "-",
           "-i", str(in_path), "-map", "0:v", "-map", "1:a?",
           "-c:v", "libx264", "-crf", "18", "-pix_fmt", "yuv420p", "-c:a", "copy",
           str(out_path)]
    writer = subprocess.Popen(cmd, stdin=subprocess.PIPE)

    n = 0
    while True:
        ok, frame = cap.read()
        if not ok:                                   # no more frames
            break
        ycc = cv2.cvtColor(frame, cv2.COLOR_BGR2YCrCb).astype(np.float64)
        ycc[:, :, 0] = embed_bits(ycc[:, :, 0], bits, key, alpha)   # watermark the brightness only
        frame = cv2.cvtColor(ycc.astype(np.uint8), cv2.COLOR_YCrCb2BGR)
        writer.stdin.write(frame.tobytes())
        n += 1

    cap.release()
    writer.stdin.close()
    writer.wait()
    return n


def read_video(path, key, size=None, max_frames=None,every = 1):
    """Read the hidden ID from a video.

    size: the (width, height) the video was watermarked at. If the leaked copy was
          resized, every frame is scaled back to this size so the 8x8 tiles line up again.
    Returns (student ID or None, the summed scores, frames used, frames that alone gave the ID).
    """
    cap = cv2.VideoCapture(str(path))
    total = np.zeros(PAYLOAD_BITS)
    n = 0
    alone_ok = 0
    while max_frames is None or n < max_frames:
        ok, frame = cap.read()
        if not ok:
            break
        for _ in range(every - 1):     # skip ahead: only check one frame out of every `every`
            cap.grab()
        if size is not None and (frame.shape[1], frame.shape[0]) != size:
            frame = cv2.resize(frame, size, interpolation=cv2.INTER_LINEAR)
        gray = cv2.cvtColor(frame, cv2.COLOR_BGR2YCrCb)[:, :, 0].astype(np.float64)

        scores = detect_bits(gray, key, PAYLOAD_BITS)
        total += scores                                          # add up over frames
        one_frame_id, _ = read_payload([1 if s > 0 else 0 for s in scores])
        alone_ok += one_frame_id is not None
        n += 1
    cap.release()

    student, _ = read_payload([1 if s > 0 else 0 for s in total])
    return student, total, n, alone_ok


def reencode(in_path, out_path, crf, scale=1.0):
    """Attack: re-compress the video like a video site would (higher crf = worse quality)."""
    vf = ["-vf", f"scale=trunc(iw*{scale}/2)*2:trunc(ih*{scale}/2)*2"] if scale != 1.0 else []
    cmd = [FFMPEG, "-y", "-loglevel", "error", "-i", str(in_path), *vf,
           "-c:v", "libx264","-preset", "veryfast", "-crf", str(crf), "-pix_fmt", "yuv420p", "-an", str(out_path)]
    subprocess.run(cmd, check=True)