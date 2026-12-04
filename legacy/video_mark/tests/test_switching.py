# -----
# A lecture that switches camera -> screen share -> camera (test_media/switching_clip.mp4, synthetic:
# lecture_clip 0-60 s, composite_clip scaled to 720p, lecture_clip 60-120 s). Every piece is checked
# (everyNth=1) so the per-piece mode log is complete. Checks:
#   - camera pieces before and after the share are marked, share pieces are composite mode / copied
#   - the output decodes cleanly with the source's frame count
#   - detect.py finds the fingerprint in both camera stretches and nowhere inside the share
#   python tests\test_switching.py
# -----
import json
import re
import subprocess
import sys
import tempfile
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "core"))
from video_tools import FFMPEG            # noqa: E402
from detector import find_id              # noqa: E402
from payload import fingerprint           # noqa: E402

FFPROBE = str(Path(FFMPEG).with_name("ffprobe.exe"))
SRC = ROOT / "test_media" / "switching_clip.mp4"
KEY, FP = 1234, fingerprint("tsitseluk1")
SHARE = (60.0, 105.0)                     # the screen-share stretch in the clip (60 s camera + 45 s composite + camera)
TAIL = 160.0                              # the last piece is a 2 s tail: too short to judge, copied
tmp = Path(tempfile.mkdtemp(prefix="am_sw_"))
out = tmp / "switching_wm.mp4"

r = subprocess.run(["node", str(ROOT / "tests" / "js" / "pipeline_cli.js"), str(SRC), str(out), str(FP), "everyNth=1", "video=true"],
                   capture_output=True, text=True, encoding="utf-8", errors="replace")
if r.returncode:
    sys.exit(f"pipeline failed:\n{r.stdout[-2000:]}\n{r.stderr[-2000:]}")
text = r.stdout.replace("\r", "\n")
piece_lines = re.findall(r"piece (\d+)/\d+ @ (\d+:\d\d): (camera|composite) mode, (marked|copied)[^\n]*", text)
skips = re.findall(r"piece (\d+)/\d+: irregular frame timing[^\n]*", text)
stats = json.loads(text.strip().splitlines()[-1])

print("per-piece log:")
for m in re.findall(r"(piece \d+/\d+[^\n]*)", text):
    print("  " + m.strip())
print("  " + re.search(r"(done: [^\n]*)", text).group(1))

ok = True
def report(flag, label, detail=""):
    global ok
    ok &= flag
    print(f"{'OK ' if flag else 'BAD'}  {label:44} {detail}")

def t(s):
    m, sec = s.split(":")
    return int(m) * 60 + int(sec)

before = [p for p in piece_lines if t(p[1]) < SHARE[0]]
inside = [p for p in piece_lines if SHARE[0] <= t(p[1]) < SHARE[1] - 10]       # pieces fully inside the share
seam = [p for p in piece_lines if SHARE[1] - 10 <= t(p[1]) < SHARE[1]]          # the piece that straddles the seam
after = [p for p in piece_lines if SHARE[1] <= t(p[1]) < TAIL]
marked = lambda ps: sum(p[3] == "marked" for p in ps)
report(before and all(p[2] == "camera" for p in before) and marked(before) >= 3, "camera pieces before the share marked", f"{marked(before)} of {len(before)} pieces (the rest: too little texture)")
report(inside and all(p[2] == "composite" and p[3] == "copied" for p in inside), "share pieces composite mode, copied", f"{len(inside)} pieces")
report(after and all(p[2] == "camera" for p in after) and marked(after) >= 3, "camera pieces after the share marked", f"{marked(after)} of {len(after)} pieces" + (f"; seam piece: {len(skips)} skipped for irregular timing, {len(seam)} checked" if skips or seam else ""))
report(stats["modes"]["composite"] >= len(inside) and stats["marked"] == marked(before) + marked(after) + marked(seam), "finished-line counts match the log", stats["summary"])

def probe(path):
    r = subprocess.run([FFPROBE, "-v", "error", "-show_entries", "stream=codec_type,nb_read_frames", "-count_frames", "-of", "json", str(path)],
                       capture_output=True, text=True)
    return {s["codec_type"]: int(s["nb_read_frames"]) for s in json.loads(r.stdout)["streams"]}

src, got = probe(SRC), probe(out)
# (the audio is re-encoded with the audio mark: the encoder's priming frame and the half-frame shift add up to 2 frames)
report(src["video"] == got["video"] and 0 <= got["audio"] - src["audio"] <= 2, "frame counts (video, audio)", f"{got} (source {src})")
dec = subprocess.run([FFMPEG, "-v", "error", "-i", str(out), "-f", "null", "-"], capture_output=True, text=True)
errors = [l for l in dec.stderr.splitlines() if l.strip()]
report(not errors, "full decode", "clean" if not errors else f"{len(errors)} messages, first: {errors[0][:120]}")

found = find_id(out, KEY)
ids = Counter(f for f, _ in found)
starts = sorted(s for f, s in found if f == FP)
report(set(ids) <= {FP} and ids[FP] > 0, "detect.py finds only the right fingerprint", f"{dict(ids)} (want {FP})")
report(any(s < SHARE[0] - 8 for s in starts), "windows in the camera stretch before the share", f"starts {[round(s) for s in starts if s < SHARE[0]]}")
report(any(s >= SHARE[1] for s in starts), "windows in the camera stretch after the share", f"starts {[round(s) for s in starts if s >= SHARE[1]]}")
report(not any(SHARE[0] <= s < SHARE[1] - 8 for s in starts), "no window inside the share", f"starts {[round(s) for s in starts if SHARE[0] <= s < SHARE[1] - 8]}")

print(f"\noutput: {out}")
print("all good" if ok else "FAILED")
sys.exit(0 if ok else 1)
