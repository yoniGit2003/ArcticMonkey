# -----
# Offline check of the phase-3 output path, using the desktop ffmpeg in place of ffmpeg.wasm:
#   TS segments -> ~10 s groups -> per-group "-copyts ... -c copy" remux to fragmented MP4
#   -> extension/lib/mp4.js glues init + fragments -> ffprobe says the result is one continuous video.
#   python tests\test_fmp4_glue.py
# -----
import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "core"))
from video_tools import FFMPEG  # noqa: E402

FFPROBE = str(Path(FFMPEG).with_name("ffprobe.exe"))
SRC = ROOT / "test_media" / "lecture_clip.mp4"
tmp = Path(tempfile.mkdtemp(prefix="am_glue_"))


def run(*cmd):
    return subprocess.run([str(c) for c in cmd], capture_output=True, text=True, encoding="utf-8", errors="replace")


def probe(path):
    r = run(FFPROBE, "-v", "error", "-show_entries", "format=duration:stream=codec_type,nb_read_frames,start_time",
            "-count_frames", "-of", "json", path)
    return json.loads(r.stdout)


# 1. HLS-like TS segments (4 s each, as a CDN would serve)
run(FFMPEG, "-y", "-loglevel", "error", "-i", SRC, "-c", "copy", "-bsf:v", "h264_mp4toannexb", "-f", "segment",
    "-segment_time", "4", "-reset_timestamps", "0", tmp / "seg_%04d.ts")
segs = sorted(tmp.glob("seg_*.ts"))
print(f"{len(segs)} TS segments")

# 2. groups of ~10 s = 3 segments, concatenated bytes
groups = []
for i in range(0, len(segs), 3):
    g = tmp / f"group_{i // 3:03d}.ts"
    g.write_bytes(b"".join(s.read_bytes() for s in segs[i:i + 3]))
    groups.append(g)

# 3. the first timestamp, parsed from ffmpeg's banner exactly like Runner.probe (informational)
banner = run(FFMPEG, "-i", groups[0], "-c", "copy", "-f", "null", "-").stderr
start = float(re.search(r"Duration: [^,]*, start: ([-\d.]+)", banner).group(1))
print(f"stream starts at {start} s")

# 4. per-group remux with the same arguments as ffmpeg_runner.remuxCopy (keep MOVFLAGS in sync!)
MOVFLAGS = "frag_keyframe+delay_moov+default_base_moof+frag_discont"
runner_src = (ROOT / "extension" / "lib" / "ffmpeg_runner.js").read_text(encoding="utf-8")
assert f'MOVFLAGS = "{MOVFLAGS}"' in runner_src, "test and ffmpeg_runner.js disagree on movflags"
outs = []
for g in groups:
    o = g.with_suffix(".mp4")
    r = run(FFMPEG, "-y", "-loglevel", "error", "-copyts", "-avoid_negative_ts", "disabled", "-itsoffset", str(-start), "-i", g,
            "-map", "0:v:0", "-map", "0:a?", "-c", "copy", "-bsf:a", "aac_adtstoasc",
            "-movflags", MOVFLAGS, "-f", "mp4", o)
    assert r.returncode == 0, r.stderr
    outs.append(o)

# 5. glue with the extension's mp4.js
glued = tmp / "glued.mp4"
r = run("node", ROOT / "tests" / "js" / "glue_cli.js", glued, *outs)
assert r.returncode == 0, r.stderr
print(r.stdout.strip().splitlines()[-1])

# 6. compare with the source
src, out = probe(SRC), probe(glued)
sd, od = float(src["format"]["duration"]), float(out["format"]["duration"])
sv = next(s for s in src["streams"] if s["codec_type"] == "video")
ov = next(s for s in out["streams"] if s["codec_type"] == "video")
ok = abs(sd - od) < 0.5 and sv["nb_read_frames"] == ov["nb_read_frames"] and abs(float(ov.get("start_time", 0))) < 0.1
print(f"source: {sd:.2f} s, {sv['nb_read_frames']} frames   glued: {od:.2f} s, {ov['nb_read_frames']} frames, start {ov.get('start_time')}")
# decode the whole thing: any timestamp/continuity problem shows up as errors here
dec = run(FFMPEG, "-v", "error", "-i", glued, "-f", "null", "-")
errors = [l for l in dec.stderr.splitlines() if l.strip()]
print(f"full decode: {'clean' if not errors else str(len(errors)) + ' messages, first: ' + errors[0]}")
ok &= not errors
print("OK: glued fMP4 is one continuous video" if ok else "BAD")
sys.exit(0 if ok else 1)
