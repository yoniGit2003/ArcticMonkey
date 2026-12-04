# -----
# Step 6a: does an AUDIO watermark survive what people do to a leaked lecture?
#
#   python core\step6a_audio.py test_media\lecture.panobf1                  (the whole lecture, slow)
#   python core\step6a_audio.py test_media\lecture.panobf1 --start 1200 --minutes 10
#   python core\step6a_audio.py test_media\lecture.panobf1 --clips          (also render ear-test clips)
#
# For every strength: watermark the audio and save it the way the extension does (AAC 128k).
# Then attack THAT file (re-encode, resample, mono, volume), run the detector and print a table.
# Controls: the original (no mark) and the wrong key must both give "nothing".
# -----
import argparse
import os
import subprocess
import tempfile
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np

from audio_tools import decode_mono, embed_file
from audio_watermark import FS, HOP, detect, frame_band_energies
from payload import fingerprint, make_payload
from video_tools import FFMPEG

KEY = 1234
IDENTITY = "jdoe"
S16 = "aformat=sample_fmts=s16"          # "saved as a normal 16-bit file" after a filter-only attack

# name, encoder arguments (None = no new file), filters applied to the result before detecting
ATTACKS = [
    ("as delivered (AAC 128k)", None, None),
    ("AAC 128k", ["-c:a", "aac", "-b:a", "128k", "-f", "mp4"], None),
    ("AAC 96k", ["-c:a", "aac", "-b:a", "96k", "-f", "mp4"], None),
    ("AAC 64k", ["-c:a", "aac", "-b:a", "64k", "-f", "mp4"], None),
    ("MP3 128k", ["-c:a", "libmp3lame", "-b:a", "128k", "-f", "mp3"], None),
    ("MP3 96k", ["-c:a", "libmp3lame", "-b:a", "96k", "-f", "mp3"], None),
    ("MP3 64k", ["-c:a", "libmp3lame", "-b:a", "64k", "-f", "mp3"], None),
    ("resample 44.1 -> 48 kHz", None, "aresample=48000," + S16),
    ("stereo -> mono", None, "pan=mono|c0=0.5*c0+0.5*c1," + S16),
    ("volume +6 dB (clips)", None, "volume=6dB," + S16),
    ("volume -6 dB", None, "volume=-6dB," + S16),
    ("starts 64 ms late", None, "adelay=64:all=1," + S16),
    ("first 40 ms cut off", None, "atrim=start=0.04,asetpts=PTS-STARTPTS," + S16),
    ("first 5 min 7.3 s cut off", None, "atrim=start=307.3,asetpts=PTS-STARTPTS," + S16),
    ("only minutes 30-40", None, "atrim=start=1800:end=2400,asetpts=PTS-STARTPTS," + S16),
    ("all: mono 48 kHz -6 dB MP3 64k", ["-ac", "1", "-ar", "48000", "-af", "volume=-6dB",
                                         "-c:a", "libmp3lame", "-b:a", "64k", "-f", "mp3"], None),
    ("extra: MP3 32k mono", ["-ac", "1", "-c:a", "libmp3lame", "-b:a", "32k", "-f", "mp3"], None),
]
LENGTHS = [0.5, 1, 2, 5, 10, 20, 30, 60]      # minutes: how much of the file is enough?


def run_row(job):
    """One table row (runs in its own process). Returns a dict."""
    label, src, encoder, af, key, identity, tmp = job
    path = src
    if encoder:
        path = os.path.join(tmp, f"{os.getpid()}_{abs(hash(label))}.bin")
        subprocess.run([FFMPEG, "-y", "-loglevel", "error", "-i", str(src), "-vn", *encoder, path], check=True)
    BE = frame_band_energies(decode_mono(path, af))
    if encoder:
        os.remove(path)

    truth, bits = fingerprint(identity), np.array(make_payload(identity))
    results = detect(BE, key)
    passed = {r["fingerprint"] for r in results if r["fingerprint"] is not None}
    best = results[0]

    needs = None                                         # shortest prefix that already gives the ID
    per_minute = 60 * FS / HOP
    for minutes in LENGTHS + [len(BE) / per_minute]:
        part = BE[:int(minutes * per_minute)]
        if detect(part, key, [(best["r"], best["q"])])[0]["fingerprint"] == truth:
            needs = minutes
            break
    return {"label": label, "passed": passed, "truth": truth, "strength": best["strength"],
            "weakest": float(np.abs(best["z"]).min()), "wrong_bits": int(((best["z"] > 0) != (bits == 1)).sum()),
            "offset_s": best["offset_s"], "needs": needs}


def verdict(row):
    if not row["passed"]:
        return "nothing"
    if row["passed"] == {row["truth"]}:
        return "READ"
    return "WRONG ID !!"


def fmt(row):
    needs = "-" if row["needs"] is None else f"{round(row['needs'], 1):g} min"
    return (f"| {row['label']:32} | {verdict(row):11} | {row['wrong_bits']:3d} / 112 | {row['strength']:8.1f} "
            f"| {row['weakest']:7.1f} | {row['offset_s']:7.3f} s | {needs:>7} |")


HEADER = (f"| {'attack':32} | {'detector':11} | wrong bits | strength | weakest | pattern @ | needs   |\n"
          f"|{'-' * 34}|{'-' * 13}|{'-' * 12}|{'-' * 10}|{'-' * 9}|{'-' * 11}|{'-' * 9}|")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("source")
    ap.add_argument("--start", type=float, default=None, help="seconds")
    ap.add_argument("--minutes", type=float, default=None)
    ap.add_argument("--depths", type=float, nargs="+", default=[1.0], help="strengths in dB")
    ap.add_argument("--jobs", type=int, default=3)
    ap.add_argument("--out", default=str(Path(__file__).parent.parent / "output" / "audio6a"))
    args = ap.parse_args()

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    duration = args.minutes * 60 if args.minutes else None
    lines = []

    def say(text=""):
        print(text, flush=True)
        lines.append(text)

    say(f"source {args.source}  start {args.start or 0:.0f}s  length {'all' if not duration else f'{duration:.0f}s'}")
    say(f"identity {IDENTITY!r} -> fingerprint {fingerprint(IDENTITY)}, key {KEY}")
    say("strength = average |z| over the 112 bits (no watermark: about 1); weakest = the smallest |z|;")
    say("pattern @ = where inside the repeating 23.8 s pattern the detector found the file to start;")
    say("needs = the shortest beginning of the (attacked) file that already gives the ID.")

    with tempfile.TemporaryDirectory(prefix="arcticmonkey_audio_") as tmp, ProcessPoolExecutor(args.jobs) as pool:
        # control: the original, cut and encoded exactly like a delivered copy but with no mark
        plain = os.path.join(tmp, "plain.m4a")
        subprocess.run([FFMPEG, "-y", "-loglevel", "error", *(["-ss", str(args.start)] if args.start else []),
                        *(["-t", str(duration)] if duration else []), "-i", args.source, "-vn",
                        "-c:a", "aac", "-b:a", "128k", plain], check=True)
        controls = [("control: no watermark", plain, None, None, KEY, IDENTITY, tmp)]

        for depth in args.depths:
            delivered = out / f"delivered_{depth:g}dB.m4a"
            st = embed_file(args.source, delivered, IDENTITY, KEY, depth, start=args.start, duration=duration)
            say(f"\n## strength {depth:g} dB   (the change is {st['mark_db']:.1f} dB below the audio; "
                f"embedding {st['seconds'] / 60:.0f} min took {st['wall']:.0f} s in Python)")
            say(HEADER)
            jobs = [(label, str(delivered), enc, af, KEY, IDENTITY, tmp) for label, enc, af in ATTACKS]
            jobs.append(("control: wrong key", str(delivered), None, None, KEY + 1, IDENTITY, tmp))
            for row in pool.map(run_row, jobs + controls):
                say(fmt(row))
            controls = []

    (out / "results.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"\nsaved {out / 'results.txt'}")


if __name__ == "__main__":
    main()
