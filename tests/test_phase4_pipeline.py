# -----
# Phase 4 end to end, offline: the extension's pipeline (extension/lib/pipeline.js) on the test clip
# with the SAME ffmpeg.wasm core the extension ships, then:
#   - ffprobe: same frame count and duration as the source, clean full decode
#   - core/detect.py recovers the fingerprint
#   - after a crf-28 re-encode (what a re-upload does) it still does
#   python tests\test_phase4_pipeline.py [extra pipeline args, e.g. alpha=30 floor=0 everyNth=6]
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
from video_tools import FFMPEG, reencode   # noqa: E402
from detector import find_id              # noqa: E402
from payload import fingerprint           # noqa: E402

FFPROBE = str(Path(FFMPEG).with_name("ffprobe.exe"))
SRC = ROOT / "test_media" / "lecture_clip.mp4"
KEY, FP = 1234, fingerprint("tsitseluk1")
tmp = Path(tempfile.mkdtemp(prefix="am_p4_"))
out = tmp / "watermarked.mp4"


def run(*cmd, check=True):
    r = subprocess.run([str(c) for c in cmd], capture_output=True, text=True, encoding="utf-8", errors="replace")
    if check and r.returncode:
        sys.exit(f"command failed: {cmd[0]}\n{r.stdout}\n{r.stderr}")
    return r


def probe(path):
    r = run(FFPROBE, "-v", "error", "-show_entries", "format=duration:stream=codec_type,nb_read_frames,start_time,width,height",
            "-count_frames", "-of", "json", path)
    return json.loads(r.stdout)


t0 = time.time()
r = run("node", ROOT / "tests" / "js" / "pipeline_cli.js", SRC, out, FP, "video=true", *sys.argv[1:])
print(r.stdout.strip().splitlines()[-1])
print(f"pipeline: {time.time() - t0:.0f} s total (Node + wasm)")

ok = True
def report(flag, label, detail=""):
    global ok
    ok &= flag
    print(f"{'OK ' if flag else 'BAD'}  {label:40} {detail}")

src, got = probe(SRC), probe(out)
sv = next(s for s in src["streams"] if s["codec_type"] == "video")
gv = next(s for s in got["streams"] if s["codec_type"] == "video")
sa = next((s for s in src["streams"] if s["codec_type"] == "audio"), None)
ga = next((s for s in got["streams"] if s["codec_type"] == "audio"), None)
report(sv["nb_read_frames"] == gv["nb_read_frames"], "video frame count", f"{gv['nb_read_frames']} (source {sv['nb_read_frames']})")
report(abs(float(src["format"]["duration"]) - float(got["format"]["duration"])) < 0.2, "duration", f"{float(got['format']['duration']):.2f} s (source {float(src['format']['duration']):.2f})")
report((gv["width"], gv["height"]) == (sv["width"], sv["height"]), "size", f"{gv['width']}x{gv['height']}")
if sa:
    # the audio is re-encoded with the audio mark: the same frames plus the encoder's priming frame and the half-frame shift
    report(ga is not None and 0 <= int(ga["nb_read_frames"]) - int(sa["nb_read_frames"]) <= 2, "audio frame count", f"{ga and ga['nb_read_frames']} (source {sa['nb_read_frames']})")
dec = run(FFMPEG, "-v", "error", "-i", out, "-f", "null", "-", check=False)
errors = [l for l in dec.stderr.splitlines() if l.strip()]
report(not errors, "full decode", "clean" if not errors else f"{len(errors)} messages, first: {errors[0][:120]}")

found = find_id(out, KEY, size=(sv["width"], sv["height"]))
ids = Counter(f for f, _ in found)
report(set(ids) == {FP}, "detect.py on the output", f"{dict(ids)}  (want {FP})")

attacked = tmp / "attacked.mp4"
reencode(out, attacked, crf=28)
found = find_id(attacked, KEY, size=(sv["width"], sv["height"]))
ids = Counter(f for f, _ in found)
report(set(ids) == {FP} and ids[FP] >= 3, "detect after crf-28 re-encode", f"{dict(ids)}")

print(f"\noutput: {out}")
print("all good" if ok else "FAILED")
sys.exit(0 if ok else 1)
