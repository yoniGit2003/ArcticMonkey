# -----
# The pipeline over the real 2-hour Panopto podcast file (test_media/lecture.panobf1) with the
# wasm core the extension ships, on ONE worker (the worst case for the core's exec limit):
# moov parsing / sample tables / fragment writing on a real file, 75 audio pieces, then
# packet counts, clean decodes, sync at the end of the lecture, and core/detect.py's reading.
# Also: sources whose audio cannot be marked come out as unmarked copies.
#   python tests\test_full_lecture.py
# -----
import json
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "core"))
from audio_tools import read_file   # noqa: E402
from payload import fingerprint     # noqa: E402
from video_tools import FFMPEG      # noqa: E402

FFPROBE = str(Path(FFMPEG).with_name("ffprobe.exe"))
SRC = ROOT / "test_media" / "lecture.panobf1"
KEY, FP = 1234, fingerprint("tsitseluk1")
tmp = Path(tempfile.mkdtemp(prefix="am_full_"))
out = tmp / "lecture_marked.mp4"


def run(*cmd, check=True, binary=False):
    r = subprocess.run([str(c) for c in cmd], capture_output=True, **({} if binary else dict(text=True, encoding="utf-8", errors="replace")))
    if check and r.returncode:
        sys.exit(f"command failed: {cmd[0]}\n{'' if binary else r.stdout[-2000:]}\n{r.stderr[-2000:]}")
    return r


def pipeline(src, dst, *opts):
    r = run("node", ROOT / "tests" / "js" / "pipeline_cli.js", src, dst, FP, *opts)
    return json.loads(r.stdout.strip().splitlines()[-1]), r.stdout


def count(path):
    r = run(FFPROBE, "-v", "error", "-show_entries", "format=duration:stream=codec_type,nb_read_packets", "-count_packets", "-of", "json", path)
    j = json.loads(r.stdout)
    return {s["codec_type"]: int(s["nb_read_packets"]) for s in j["streams"]}, float(j["format"]["duration"])


def packets(path, stream):
    """size + hash of every packet of one stream"""
    text = run(FFMPEG, "-loglevel", "error", "-i", path, "-map", f"0:{stream}", "-c", "copy", "-f", "framemd5", "-").stdout
    return [[f.strip() for f in l.split(",")[4:6]] for l in text.splitlines() if l and not l.startswith("#")]


def pcm(path, start, seconds):
    raw = run(FFMPEG, "-loglevel", "error", "-ss", start, "-t", seconds, "-i", path, "-vn", "-ac", "1", "-f", "s16le", "-", binary=True).stdout
    return np.frombuffer(raw, dtype=np.int16).astype(np.float64)


ok = True
def report(flag, label, detail=""):
    global ok
    ok &= bool(flag)
    print(f"{'OK ' if flag else 'BAD'}  {label:44} {detail}")


t0 = time.time()
stats, _ = pipeline(SRC, out, "workers=1")
print(f"pipeline: {time.time() - t0:.0f} s on one worker; {stats['summary']}")
a = stats["audio"]
report(a["marked"] and a["unmatched"] == 0, "audio marked, every join on matching windows", f"{a.get('pieces')} pieces, {a.get('joins')} joins, {a.get('moved')} moved")
sc, sd = count(SRC)
oc, od = count(out)
report(sc.get("video") == oc.get("video"), "video packets", f"{oc.get('video')} (source {sc.get('video')})")
# the audio is encoded again: + the encoder's priming packet and the half-frame shift
report(0 <= oc.get("audio", -9) - sc.get("audio", 0) <= 2, "audio packets", f"{oc.get('audio')} (source {sc.get('audio')})")
report(abs(sd - od) < 0.5, "duration", f"{od:.2f} s (source {sd:.2f})")
dec = run(FFMPEG, "-v", "error", "-i", out, "-f", "null", "-", check=False)
errors = [l for l in dec.stderr.splitlines() if l.strip()]
report(not errors, "full decode", "clean" if not errors else f"{len(errors)} messages, first: {errors[0][:120]}")
lags = []
for start in (600, 3600, 7000):                                    # sync: source vs output, 20 s each
    x, y = pcm(SRC, start, 20), pcm(out, start, 20)
    n = min(len(x), len(y)) - 4000
    lags.append(int(np.argmax([x[2000:2000 + n] @ y[2000 + l:2000 + l + n] for l in range(-2000, 2001)])) - 2000)
report(lags == [0, 0, 0], "audio in sync at 10 / 60 / 117 min", f"lag {lags} samples")
verdict, best = read_file(out, KEY)
report(verdict == FP, "detector on the whole file", f"fingerprint {verdict} (want {FP}), strength {best['strength']:.1f}")
verdict, best = read_file(out, KEY, start=3000, duration=120)
report(verdict == FP, "detector on 2 minutes from the middle", f"fingerprint {verdict}, strength {best['strength']:.1f}")

# ---- audio that cannot be marked: the download is an unmarked copy and the log says so ----
cut = ["-ss", "1500", "-t", "60", "-i", SRC]
cases = [("no audio track", [*cut, "-an", "-c", "copy"]),
         ("MP3 audio", [*cut, "-c:v", "copy", "-c:a", "libmp3lame", "-b:a", "128k"]),
         ("audio switched off (audio=false)", [*cut, "-c", "copy"])]
for i, (label, args) in enumerate(cases):
    s, o = tmp / f"case{i}.mp4", tmp / f"case{i}_out.mp4"
    run(FFMPEG, "-y", "-loglevel", "error", *args, "-f", "mp4", s)
    st, text = pipeline(s, o, *(["audio=false"] if "off" in label else []))
    same = packets(s, "v") == packets(o, "v") and (label == "no audio track" or packets(s, "a") == packets(o, "a"))
    dec = run(FFMPEG, "-v", "error", "-i", o, "-f", "null", "-", check=False)
    said = "THIS DOWNLOAD CARRIES NO WATERMARK" in text
    report(not st["audio"]["marked"] and same and not dec.stderr.strip() and said, f"unmarked copy: {label}", f"{st['audio'].get('note')}; packets identical: {same}; logged: {said}")

print(f"\noutput: {out}")
print("all good" if ok else "FAILED")
sys.exit(0 if ok else 1)
