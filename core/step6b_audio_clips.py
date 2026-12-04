# -----
# Step 6b: before / after clips of the audio watermark, for an ear test with headphones.
#
#   python core\step6b_audio_clips.py test_media\lecture.panobf1
#   python core\step6b_audio_clips.py test_media\lecture.panobf1 --loud 6169 --quiet 2157 --depths 0.5 1 2
#
# Picks a LOUD stretch (the loudest 25 s) and a QUIET one (little, soft speech with silence in
# between) and writes for each:
#   <name>_original.wav            what Panopto serves, untouched
#   <name>_<strength>dB.wav        watermarked, lossless: any difference you hear is the mark
#   <name>_<strongest>dB_difference.wav   only what was added (watermarked minus original)
#   as_delivered\...m4a            the same after the AAC 128k encode the extension would do,
#                                  including the original (so "re-encoding" and "mark" stay separate)
# -----
import argparse
import subprocess
from pathlib import Path

import numpy as np
from scipy.io import wavfile

from audio_tools import AAC_128, decode_mono, embed_file
from audio_watermark import FS
from video_tools import FFMPEG

KEY, IDENTITY, SECONDS = 1234, "jdoe", 25
WAV = ["-c:a", "pcm_s16le"]


def pick_stretches(mono):
    """(loud start, quiet start) in seconds."""
    n = len(mono) // FS
    power = np.array([np.mean((mono[i * FS:(i + 1) * FS] / 32768.0) ** 2) for i in range(n)])
    db = 10 * np.log10(power + 1e-12)
    box = np.ones(SECONDS) / SECONDS
    level = 10 * np.log10(np.convolve(power, box, mode="valid") + 1e-12)
    speaking = np.convolve(db > np.median(db) - 10, box, mode="valid")       # share of seconds with speech
    some_speech = np.where((speaking >= 0.3) & (speaking <= 0.6))[0]
    quiet = some_speech[level[some_speech].argmin()] if len(some_speech) else level.argmin()
    return int(level.argmax()), int(quiet), level


def stamp(seconds):
    return f"{int(seconds) // 60}m{int(seconds) % 60:02d}s"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("source")
    ap.add_argument("--depths", type=float, nargs="+", default=[0.5, 1.0, 2.0])
    ap.add_argument("--loud", type=int, default=None, help="start second of the loud stretch")
    ap.add_argument("--quiet", type=int, default=None, help="start second of the quiet stretch")
    ap.add_argument("--out", default=str(Path(__file__).parent.parent / "output" / "audio6a" / "clips"))
    args = ap.parse_args()
    out = Path(args.out)
    (out / "as_delivered").mkdir(parents=True, exist_ok=True)

    mono = decode_mono(args.source)
    loud, quiet, level = pick_stretches(mono)
    loud = args.loud if args.loud is not None else loud
    quiet = args.quiet if args.quiet is not None else quiet
    del mono

    for kind, start in [("loud", loud), ("quiet", quiet)]:
        name = f"{kind}_{stamp(start)}"
        print(f"{name}: {SECONDS} s from {stamp(start)}, average level {level[start]:.1f} dBFS")
        cut = ["-ss", str(start), "-t", str(SECONDS), "-i", args.source, "-vn"]
        original = out / f"{name}_original.wav"
        subprocess.run([FFMPEG, "-y", "-loglevel", "error", *cut, *WAV, str(original)], check=True)
        subprocess.run([FFMPEG, "-y", "-loglevel", "error", *cut, *AAC_128,
                        str(out / "as_delivered" / f"{name}_original_aac128.m4a")], check=True)
        for depth in args.depths:
            marked = out / f"{name}_{depth:g}dB.wav"
            st = embed_file(args.source, marked, IDENTITY, KEY, depth, start, SECONDS, WAV, shift=0)
            embed_file(args.source, out / "as_delivered" / f"{name}_{depth:g}dB_aac128.m4a",
                       IDENTITY, KEY, depth, start, SECONDS, AAC_128)
            print(f"   {depth:g} dB: the change is {st['mark_db']:.1f} dB below the audio")
        a, b = wavfile.read(original)[1].astype(np.int32), wavfile.read(marked)[1].astype(np.int32)
        m = min(len(a), len(b))
        wavfile.write(out / f"{name}_{depth:g}dB_difference.wav", FS, (b[:m] - a[:m]).astype(np.int16))
    print(f"saved in {out}")


if __name__ == "__main__":
    main()
