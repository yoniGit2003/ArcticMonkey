# -----
# The detector for partly watermarked videos.
#
# Only some chunks carry the watermark, and a leaked copy may be trimmed, so we don't know
# where they are. So we look at the video a few seconds at a time ("windows"):
# add up the scores inside each window and try to read an ID from it.
# Any window that spells an ID with a correct CRC-32 is enough. Windows with no watermark
# just come out "unreadable" (a random window passes the CRC-32 about 1 time in 4 billion).
# -----
import ctypes
import os
import shutil
import sys
import tempfile

import cv2
import numpy as np

from watermark import detect_bits
from payload import read_payload, PAYLOAD_BITS


def _ascii_path(path):
    """OpenCV on Windows can't open paths with non-ASCII characters (Hebrew titles!).
    Try the 8.3 short name first; otherwise link or copy the file to a temporary ASCII path."""
    path = os.path.abspath(str(path))
    try:
        path.encode("ascii")
        return path
    except UnicodeEncodeError:
        pass
    if sys.platform == "win32":
        buf = ctypes.create_unicode_buffer(32768)
        if ctypes.windll.kernel32.GetShortPathNameW(path, buf, 32768) and buf.value and buf.value.isascii():
            return buf.value
    folder = tempfile.mkdtemp(prefix="arcticmonkey_")
    alias = os.path.join(folder, "video" + os.path.splitext(path)[1])
    try:
        os.link(path, alias)                     # instant if on the same drive
    except OSError:
        shutil.copyfile(path, alias)
    return alias


def open_video(path):
    cap = cv2.VideoCapture(_ascii_path(path))
    if not cap.isOpened():
        raise FileNotFoundError(f"could not open {path}")
    return cap


def video_size(path):
    cap = open_video(path)
    size = (int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)), int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT)))
    cap.release()
    return size


def frame_scores(path, key, size=None, sample_every=5):
    """112 scores for every `sample_every`-th frame. Returns (scores array, frame rate)."""
    cap = open_video(path)
    fps = cap.get(cv2.CAP_PROP_FPS)
    rows = []
    while True:
        ok, frame = cap.read()
        if not ok:
            break
        for _ in range(sample_every - 1):        # skip frames we don't check
            cap.grab()
        if size is not None and (frame.shape[1], frame.shape[0]) != size:
            frame = cv2.resize(frame, size, interpolation=cv2.INTER_LINEAR)
        y = cv2.cvtColor(frame, cv2.COLOR_BGR2YCrCb)[:, :, 0].astype(np.float64)
        rows.append(detect_bits(y, key, PAYLOAD_BITS))
    cap.release()
    return np.array(rows), fps


def find_id(path, key, size=None, sample_every=5, window_seconds=8, step_seconds=2):
    """Slide a window over the video. Returns a list of (student ID, start time in seconds)."""
    scores, fps = frame_scores(path, key, size, sample_every)
    per_second = fps / sample_every                      # how many checked frames per second
    win = max(1, int(window_seconds * per_second))
    step = max(1, int(step_seconds * per_second))

    found = []
    for start in range(0, max(1, len(scores) - win + 1), step):
        total = scores[start:start + win].sum(axis=0)   # add up this window's frames
        student, _ = read_payload([1 if s > 0 else 0 for s in total])
        if student is not None:
            found.append((student, start / per_second))
    return found


from collections import deque


def scan_video(path, key, size=None, sample_every=5, window_seconds=8, step_seconds=2,
               stop_after=3, progress=None):
    """Read the video ONCE with a running window sum; stop early after `stop_after` hits.

    stop_after: None = scan the whole video.
    progress:   an optional function called with the number of seconds scanned so far.
    Returns a list of (student ID, start time in seconds) for every window that gave an ID.
    """
    cap = open_video(path)
    fps = cap.get(cv2.CAP_PROP_FPS)
    per_second = fps / sample_every                      # checked frames per second of video
    win = max(1, int(window_seconds * per_second))       # checked frames in one window
    step = max(1, int(step_seconds * per_second))        # try to read an ID every `step` frames

    recent = deque()                                     # the scores of the frames inside the window
    running = np.zeros(PAYLOAD_BITS)                     # their sum
    n = 0                                                # checked frames so far
    found = []

    while True:
        ok, frame = cap.read()
        if not ok:
            break
        for _ in range(sample_every - 1):
            cap.grab()
        if size is not None and (frame.shape[1], frame.shape[0]) != size:
            frame = cv2.resize(frame, size, interpolation=cv2.INTER_LINEAR)
        y = cv2.cvtColor(frame, cv2.COLOR_BGR2YCrCb)[:, :, 0].astype(np.float64)
        scores = detect_bits(y, key, PAYLOAD_BITS)

        recent.append(scores)                            # new frame enters the window
        running += scores
        if len(recent) > win:                            # oldest frame leaves the window
            running -= recent.popleft()
        n += 1

        if len(recent) == win and (n - win) % step == 0:
            student, _ = read_payload([1 if s > 0 else 0 for s in running])
            if student is not None:
                found.append((student, (n - win) / per_second))
                if stop_after is not None and len(found) >= stop_after:
                    break

        if progress is not None and n % int(60 * per_second) == 0:
            progress(n / per_second)                     # report once per minute of video

    cap.release()
    return found