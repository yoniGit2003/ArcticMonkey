# -----
# The audio mark end to end, offline: extension/lib/pipeline.js on a 6.7 min cut of the real
# lecture (5 audio pieces, 4 joins) with the SAME ffmpeg.wasm core the extension ships and a
# pool of 3 workers, then:
#   - the video is untouched (every packet identical), the file decodes cleanly
#   - sound and picture are still in sync with the source (0 samples of lag)
#   - the pieces join without gaps or clicks: the decoded audio is compared with the exact
#     samples that went into the encoder; the frames at the joins have the same error as when
#     the same encoder does the whole thing in one go (and a deliberately naive join IS caught)
#   - core/detect.py reads the fingerprint: as is, after AAC 64k + mono, with the first 70 s cut
#   python tests\test_audio_pipeline.py [path of a longer source, default test_media\lecture.panobf1]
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
import audio_watermark as aw                        # noqa: E402
from audio_tools import read_file                   # noqa: E402
from payload import fingerprint                     # noqa: E402
from video_tools import FFMPEG                      # noqa: E402

FFPROBE = str(Path(FFMPEG).with_name("ffprobe.exe"))
KEY, FP = 1234, fingerprint("tsitseluk1")
LECTURE = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "test_media" / "lecture.panobf1"
tmp = Path(tempfile.mkdtemp(prefix="am_audio_e2e_"))
src, out, dump = tmp / "source.mp4", tmp / "marked.mp4", tmp / "encoder_input.s16le"
FRAME, PER_BLOCK = 1024, aw.BLOCK // 1024


def run(*cmd, check=True, binary=False):
    r = subprocess.run([str(c) for c in cmd], capture_output=True, **({} if binary else dict(text=True, encoding="utf-8", errors="replace")))
    if check and r.returncode:
        sys.exit(f"command failed: {cmd[0]}\n{r.stdout if not binary else ''}\n{r.stderr}")
    return r


def pcm(*args):
    """ffmpeg ... -> int16 (n, 2)"""
    return np.frombuffer(run(FFMPEG, "-loglevel", "error", *args, "-ac", "2", "-f", "s16le", "-", binary=True).stdout, dtype=np.int16).reshape(-1, 2)


ok = True
def report(flag, label, detail=""):
    global ok
    ok &= bool(flag)
    print(f"{'OK ' if flag else 'BAD'}  {label:44} {detail}")


# ---- the source: a cut of the real lecture (video and audio copied) ----
run(FFMPEG, "-y", "-loglevel", "error", "-ss", "1500", "-t", "400", "-i", LECTURE, "-c", "copy", "-f", "mp4", src)
t0 = time.time()
r = run("node", ROOT / "tests" / "js" / "pipeline_cli.js", src, out, FP, "workers=3", f"dump={dump}")
stats = json.loads(r.stdout.strip().splitlines()[-1])
print(f"pipeline: {time.time() - t0:.0f} s (Node + wasm) for 400 s of lecture; {stats['summary']}")
a = stats["audio"]
report(a["marked"] and a["pieces"] == 5 and a["joins"] == 4, "audio pieces and joins", f"{a.get('pieces')} pieces, {a.get('joins')} joins, {a.get('moved')} moved, {a.get('unmatched')} unmatched")
report(a["unmatched"] == 0, "every join on matching windows")

# ---- container and video ----
md5 = lambda p: run(FFMPEG, "-loglevel", "error", "-i", p, "-map", "0:v", "-c", "copy", "-f", "framemd5", "-").stdout
strip = lambda text: [l.split(",")[-2:] for l in text.splitlines() if l and not l.startswith("#")]      # size + hash per packet
report(strip(md5(src)) == strip(md5(out)), "video packets identical to the source", f"{len(strip(md5(out)))} packets")
dec = run(FFMPEG, "-v", "error", "-i", out, "-f", "null", "-", check=False)
errors = [l for l in dec.stderr.splitlines() if l.strip()]
report(not errors, "full decode", "clean" if not errors else f"{len(errors)} messages, first: {errors[0][:100]}")

# ---- sync: decode both the normal way (edit lists applied) ----
s_pcm, o_pcm = pcm("-i", src, "-vn"), pcm("-i", out, "-vn")
x, y = s_pcm[:, 0].astype(np.float64), o_pcm[:, 0].astype(np.float64)
def lag_at(pos, span=1 << 16, reach=3000):
    """How many samples later than in the source the output plays the audio at `pos`."""
    ref = x[pos:pos + span]
    scores = [float(ref @ y[pos + l:pos + l + span]) for l in range(-reach, reach + 1)]
    return int(np.argmax(scores)) - reach
lags = [lag_at(p) for p in (20000, len(x) // 2, len(x) - 200000)]
report(lags == [0, 0, 0], "audio in sync with the source", f"lag {lags} samples at start / middle / end")
report(abs(len(o_pcm) - len(s_pcm)) <= 2 * FRAME, "audio length", f"{len(o_pcm)} samples (source {len(s_pcm)})")

# ---- joins: decoded output vs the exact encoder input ----
D = np.fromfile(dump, dtype=np.int16).reshape(-1, 2).astype(np.float64)          # the marked samples Rm; D = 512 zeros + Rm
D = np.concatenate([np.zeros((aw.HOP, 2)), D])
run(FFMPEG, "-y", "-loglevel", "error", "-i", out, "-vn", "-c:a", "copy", "-f", "adts", tmp / "out.aac")
got = pcm("-f", "aac", "-i", tmp / "out.aac").astype(np.float64)[FRAME:]          # packet n decodes to D[(n-1)*1024 ...]
n = min(len(got), len(D)) // FRAME
err = (got[:n * FRAME] - D[:n * FRAME]).reshape(n, FRAME, 2)
sig = D[:n * FRAME].reshape(n, FRAME, 2)
frame_err = 10 * np.log10((err ** 2).mean(axis=(1, 2)) + 1e-3)                    # dB re 1 LSB, per AAC frame
frame_peak = np.abs(err).max(axis=(1, 2))
nmr = frame_err - 10 * np.log10((sig ** 2).mean(axis=(1, 2)) + 1e-3)              # error relative to the signal
joins = [(b + 1) * PER_BLOCK for b in range(a["pieces"] - 1)]                     # frame index right after each boundary
near = sorted({j + d for j in joins for d in (-2, -1, 0, 1)} & set(range(n)))
rest = np.setdiff1d(np.arange(8, n - 8), near)
active = rest[(sig[rest] ** 2).mean(axis=(1, 2)) > 100]                           # frames with sound in them
# the reference: the same samples through the same encoder in ONE go (no joins at all)
np.concatenate([np.zeros((aw.HOP, 2), dtype=np.int16), np.fromfile(dump, dtype=np.int16).reshape(-1, 2)]).tofile(tmp / "d.raw")
run("node", ROOT / "tests" / "js" / "aac_encode_cli.js", tmp / "d.raw", tmp / "single.aac", 44100, 2, 128)
one = pcm("-f", "aac", "-i", tmp / "single.aac").astype(np.float64)[FRAME:]
one_err = 10 * np.log10(((one[:n * FRAME] - D[:n * FRAME]) ** 2).reshape(n, FRAME, 2).mean(axis=(1, 2)) + 1e-3)
level = 10 * np.log10((sig ** 2).mean(axis=(1, 2)) + 1e-3)                        # dB re 1 LSB
print("     frames around the joins, signal / error pieced / error single encode (dB re 1 LSB):")
for jf in joins:
    print(f"       join at frame {jf}: " + "  ".join(f"{level[f]:.0f}/{frame_err[f]:.0f}/{one_err[f]:.0f}" for f in range(jf - 2, jf + 2) if f < n))
excess = max(frame_err[f] - max(one_err[f], 0.0) for f in near)                    # errors under 1 LSB do not count
spread = np.percentile(np.abs(frame_err[active] - one_err[active]), 99)
report(excess <= max(3.0, spread), "join frames: same error as one single encode",
       f"worst excess at a join {excess:+.1f} dB; elsewhere the two encodes differ by up to {spread:.1f} dB (99%)")
report(np.percentile(nmr[active], 50) < -20, "coding error overall", f"median {np.median(nmr[active]):.1f} dB below the signal per frame")
report(max(frame_peak[f] for f in near) <= np.percentile(frame_peak[active], 99.9), "join frames: no click",
       f"largest sample error at a join {max(frame_peak[f] for f in near):.0f}, elsewhere 99.9% {np.percentile(frame_peak[active], 99.9):.0f}")
total_err = 10 * np.log10((err ** 2).mean() / (sig ** 2).mean())
report(total_err < -15, "decoded audio = encoder input (no gap, no shift)", f"error {total_err:.1f} dB below the signal over the whole file")

# the same measure on a deliberately naive join (two separate encodes glued) must stand out
j = joins[0]
cut = lambda a0, a1, name: (D[a0 * FRAME:a1 * FRAME].astype(np.int16).tofile(tmp / f"{name}.raw"),
                            run(FFMPEG, "-y", "-loglevel", "error", "-f", "s16le", "-ar", "44100", "-ac", "2", "-i", tmp / f"{name}.raw", "-c:a", "aac", "-b:a", "128k", "-f", "adts", tmp / f"{name}.aac"))
cut(j - 40, j, "left"), cut(j, j + 40, "right")
def adts_frames(path):
    data, pos, frames = path.read_bytes(), 0, []
    while pos + 7 <= len(data):
        size = ((data[pos + 3] & 3) << 11) | (data[pos + 4] << 3) | (data[pos + 5] >> 5)
        frames.append(data[pos:pos + size]); pos += size
    return frames
left, right = adts_frames(tmp / "left.aac"), adts_frames(tmp / "right.aac")
(tmp / "naive.aac").write_bytes(b"".join(left[:41] + right[1:41]))                 # right's priming packet dropped
naive = pcm("-f", "aac", "-i", tmp / "naive.aac").astype(np.float64)[FRAME:]
ref = D[(j - 40) * FRAME:(j + 40) * FRAME]
m = min(len(naive), len(ref)) // FRAME
e2 = ((naive[:m * FRAME] - ref[:m * FRAME]) ** 2).reshape(m, FRAME, 2).mean(axis=(1, 2))
naive_nmr = 10 * np.log10(e2[40] + 1e-3) - 10 * np.log10((ref[40 * FRAME:41 * FRAME] ** 2).mean() + 1e-3)
report(naive_nmr > nmr[j] + 6, "the measure does catch a naive join", f"naive join frame {naive_nmr:.1f} dB vs ours {nmr[j]:.1f} dB")

# ---- the detector ----
def detect(label, path, **kw):
    verdict, best = read_file(path, KEY, **kw)
    report(verdict == FP, label, f"fingerprint {verdict} (want {FP}), strength {best['strength']:.1f}, pattern @ {best['offset_s']:.2f} s")
detect("detector on the output", out)
run(FFMPEG, "-y", "-loglevel", "error", "-i", out, "-vn", "-ac", "1", "-c:a", "aac", "-b:a", "64k", tmp / "attacked.m4a")
detect("detector after AAC 64k mono", tmp / "attacked.m4a")
run(FFMPEG, "-y", "-loglevel", "error", "-ss", "70.3", "-i", out, "-vn", "-c:a", "libmp3lame", "-b:a", "96k", tmp / "cut.mp3")
detect("detector with the first 70 s cut (MP3 96k)", tmp / "cut.mp3")
verdict, best = read_file(src, KEY)
report(verdict is None, "detector on the unmarked source", f"nothing (strength {best['strength']:.1f})")

print(f"\noutput: {out}")
print("all good" if ok else "FAILED")
sys.exit(0 if ok else 1)
