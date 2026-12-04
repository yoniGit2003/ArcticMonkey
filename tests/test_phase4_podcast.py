# -----
# The pipeline over the real 2-hour Panopto podcast file (test_media/lecture.panobf1), marking
# every 20th piece (~every 200 s; 30 encodes) so the run stays short while the copy path covers
# the whole file: proves moov parsing / sample tables / fragment writing on a real file, then checks
# packet counts, clean decodes and that detect.py finds the fingerprint in the first 10 minutes.
#   python tests\test_phase4_podcast.py [everyNth=20]
# -----
import json
import subprocess
import sys
import tempfile
import time
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "core"))
from video_tools import FFMPEG     # noqa: E402
from detector import find_id       # noqa: E402
from payload import fingerprint    # noqa: E402

FFPROBE = str(Path(FFMPEG).with_name("ffprobe.exe"))
SRC = ROOT / "test_media" / "lecture.panobf1"
KEY, FP = 1234, fingerprint("tsitseluk1")
tmp = Path(tempfile.mkdtemp(prefix="am_p4pod_"))
out = tmp / "podcast_wm.mp4"


def run(*cmd, check=True):
    r = subprocess.run([str(c) for c in cmd], capture_output=True, text=True, encoding="utf-8", errors="replace")
    if check and r.returncode:
        sys.exit(f"command failed: {cmd[0]}\n{r.stdout[-2000:]}\n{r.stderr[-2000:]}")
    return r


def count(path):
    r = run(FFPROBE, "-v", "error", "-show_entries", "format=duration:stream=codec_type,nb_frames,nb_read_packets", "-count_packets", "-of", "json", path)
    j = json.loads(r.stdout)
    return {s["codec_type"]: int(s.get("nb_read_packets") or s.get("nb_frames") or 0) for s in j["streams"]}, float(j["format"]["duration"])


t0 = time.time()
every = next((a for a in sys.argv[1:] if a.startswith("everyNth=")), "everyNth=20")
r = run("node", ROOT / "tests" / "js" / "pipeline_cli.js", SRC, out, FP, every, "video=true")
print("\n".join(l for l in r.stdout.splitlines() if not l.startswith("\r") and "%" not in l))
print(f"pipeline: {time.time() - t0:.0f} s")

ok = True
def report(flag, label, detail=""):
    global ok
    ok &= flag
    print(f"{'OK ' if flag else 'BAD'}  {label:40} {detail}")

sc, sd = count(SRC)
oc, od = count(out)
report(sc.get("video") == oc.get("video"), "video packets", f"{oc.get('video')} (source {sc.get('video')})")
# the audio is re-encoded with the audio mark: + the encoder's priming packet and the half-frame shift
report(0 <= oc.get("audio", -9) - sc.get("audio", 0) <= 2, "audio packets", f"{oc.get('audio')} (source {sc.get('audio')})")
report(abs(sd - od) < 0.5, "duration", f"{od:.2f} s (source {sd:.2f})")
# decode the first 90 s (covers the watermarked piece and two copy boundaries) and a window in the middle
for label, ss in (("decode 0-90 s", "0"), ("decode 60 min +60 s", "3600")):
    dec = run(FFMPEG, "-v", "error", "-ss", ss, "-i", out, "-t", "90" if ss == "0" else "60", "-f", "null", "-", check=False)
    errors = [l for l in dec.stderr.splitlines() if l.strip()]
    report(not errors, label, "clean" if not errors else f"{len(errors)} messages, first: {errors[0][:120]}")
# detect on the first traceable stretch the pipeline reports (this lecture opens with 8 min of
# screen share = composite mode = no mark; the first marked candidate is at 8:00)
stats = json.loads(r.stdout.strip().splitlines()[-1])
print("summary:", stats["summary"])
report(bool(stats["stretches"]["marked"]), "pipeline reports a traceable stretch", str(stats["stretches"]["marked"][:2]))
start = stats["stretches"]["marked"][0][0] if stats["stretches"]["marked"] else 0
head = tmp / "head.mp4"
run(FFMPEG, "-y", "-loglevel", "error", "-ss", f"{start:.0f}", "-i", out, "-t", "300", "-c", "copy", head)
found = find_id(head, KEY, size=(1280, 720))
ids = Counter(f for f, _ in found)
times = ", ".join(f"{start + t:.0f}s" for _, t in found[:12])
report(set(ids) == {FP}, f"detect.py on {start:.0f}-{start + 300:.0f} s", f"{dict(ids)} at {times} (want {FP})")
print(f"\noutput: {out}")
print("all good" if ok else "FAILED")
sys.exit(0 if ok else 1)
