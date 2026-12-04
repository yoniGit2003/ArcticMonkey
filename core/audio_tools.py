# -----
# File versions of the audio embed / detect (ffmpeg does the decoding and encoding).
#
# Embedding: decode the audio, watermark it block by block (audio_watermark.embed_block) and
# encode the result. Any video stream in the input is ignored here (the extension copies it).
#
# Detecting: decode to mono, measure the band energy of every frame once, then let
# audio_watermark.detect try every position inside the repeating pattern.
# -----
import subprocess
import time

import numpy as np

from audio_watermark import BLOCK, FS, HOP, detect, embed_block, frame_band_energies, slot_signs
from payload import make_payload
from video_tools import FFMPEG

AAC_128 = ["-c:a", "aac", "-b:a", "128k"]          # what the extension writes
# Panopto's audio is already AAC. Encoding it again on the SAME 1024-sample frame grid makes the
# encoder land on the old quantised values again and wipe out about half of a small mark (measured:
# strength 5.4 -> 3.9 at 0.5 dB). Starting the new encode half a frame later (11.6 ms of silence
# in front) avoids that (5.4 -> 5.3). The detector finds the mark at any offset.
AAC_SHIFT = 512
RATES = (44100, 48000)                              # sample rates the detector assumes the mark was made at


def _cut(start, duration):
    return (["-ss", str(start)] if start else []) + (["-t", str(duration)] if duration else [])


def decode_mono(path, af=None, start=None, duration=None, rate=FS):
    """Any audio/video file -> int16 mono samples at `rate`. `af` = ffmpeg filters applied first."""
    cmd = [FFMPEG, "-loglevel", "error", *_cut(start, duration), "-i", str(path), "-vn",
           *(["-af", af] if af else []), "-ac", "1", "-ar", str(rate), "-f", "s16le", "-"]
    return np.frombuffer(subprocess.run(cmd, check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout, dtype=np.int16)


def embed_file(in_path, out_path, identity, key, depth_db, start=None, duration=None, codec=AAC_128, shift=AAC_SHIFT):
    """Write a watermarked copy of the audio. Returns {seconds, mark_db, wall}:
    mark_db = how loud the change is compared with the audio itself (e.g. -33 dB).
    shift:  samples of silence put in front (see AAC_SHIFT); use 0 for lossless output."""
    t0 = time.time()
    channels = 2
    pcm = ["-ac", str(channels), "-ar", str(FS), "-f", "s16le"]
    reader = subprocess.Popen([FFMPEG, "-loglevel", "error", *_cut(start, duration), "-i", str(in_path), "-vn", *pcm, "-"],
                              stdout=subprocess.PIPE)
    writer = subprocess.Popen([FFMPEG, "-y", "-loglevel", "error", *pcm, "-i", "-", *codec, str(out_path)], stdin=subprocess.PIPE)
    writer.stdin.write(np.zeros((shift, channels), dtype=np.int16).tobytes())
    signs = slot_signs(make_payload(identity), key)
    n, sig, diff = 0, 0.0, 0.0
    tail = np.zeros((0, channels), dtype=np.int16)          # the last HOP samples of the block before
    b = 0
    while True:
        cur = np.frombuffer(reader.stdout.read(BLOCK * channels * 2), dtype=np.int16).reshape(-1, channels)
        if not len(cur) and (b == 0 or len(tail) < HOP):
            break
        x = np.concatenate([tail, cur])
        y = embed_block(x, b, signs, depth_db)
        writer.stdin.write(y.tobytes())
        n += len(cur)
        sig += float((cur.astype(np.float64) ** 2).sum())
        diff += float(((y.astype(np.float64) - x[:len(y)]) ** 2).sum())
        if len(cur) < BLOCK:
            break
        tail = cur[-HOP:]
        b += 1
    reader.wait()
    writer.stdin.close()
    writer.wait()
    return {"seconds": n / FS, "mark_db": 10 * np.log10(diff / sig) if diff else -np.inf, "wall": time.time() - t0}


def read_file(path, key, af=None, start=None, duration=None, rates=RATES):
    """Detect. Returns (verdict, best) where verdict is a fingerprint, None (nothing readable)
    or "conflict" (different fingerprints passed the CRC: never accuse), and best is the
    strongest candidate's dict from audio_watermark.detect (plus "rate")."""
    best = None
    for rate in rates:
        results = detect(frame_band_energies(decode_mono(path, af, start, duration, rate)), key)
        if not results:
            continue
        passed = {r["fingerprint"] for r in results if r["fingerprint"] is not None}
        if best is None or passed:
            best = {**results[0], "rate": rate}
        if passed:
            return (next(iter(passed)) if len(passed) == 1 else "conflict"), best
    return None, best
