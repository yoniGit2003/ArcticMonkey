# -----
# Node vs Python: the audio embedder gives the SAME 16-bit samples on both sides
# (extension/lib/audiomark.js == core/audio_watermark.embed_block), block edges included,
# and the detector reads the fingerprint from the JS output.
#   python tests\test_audio_match.py
# -----
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "core"))
import audio_watermark as aw                        # noqa: E402
from payload import fingerprint, make_payload      # noqa: E402
from video_tools import FFMPEG                      # noqa: E402

KEY, FP = 1234, fingerprint("tsitseluk1")
tmp = Path(tempfile.mkdtemp(prefix="am_audio_"))
rng = np.random.default_rng(7)


def speech(seconds, channels=2):
    """Real lecture audio (the test clip, looped if needed) as int16 (n, channels)."""
    raw = subprocess.run([FFMPEG, "-loglevel", "error", "-stream_loop", "-1", "-i", str(ROOT / "test_media" / "lecture_clip.mp4"),
                          "-vn", "-t", str(seconds), "-ac", str(channels), "-ar", "44100", "-f", "s16le", "-"],
                         check=True, stdout=subprocess.PIPE).stdout
    return np.frombuffer(raw, dtype=np.int16).reshape(-1, channels)


def noise(n, channels, scale):
    return np.clip(rng.standard_normal((n, channels)) * scale, -32768, 32767).astype(np.int16)


long = speech(200)
two = long.copy()
two[:, 1] = np.roll(long[:, 1], 4000) // 2          # really different left and right
CASES = [
    ("speech 200 s stereo (3 blocks), 1 dB", long, 1.0),
    ("speech, different L and R, 2 dB", two[:aw.BLOCK + 99999], 2.0),
    ("speech mono 100 s, 0.5 dB", speech(100, 1), 0.5),
    ("exactly one block", long[:aw.BLOCK], 1.0),
    ("one block minus half a frame", long[:aw.BLOCK - aw.HOP], 1.0),
    ("one block plus 1 sample", long[:aw.BLOCK + 1], 1.0),
    ("0.05 s (shorter than a tile)", long[100000:102205], 1.0),
    ("loud noise that clips", noise(300000, 2, 30000), 2.0),
    ("speech then digital silence", np.concatenate([long[:600000], np.zeros((500000, 2), dtype=np.int16)]), 1.0),
    ("depth 0 changes nothing", long[:500000], 0.0),
]

ok = True
def report(flag, label, detail=""):
    global ok
    ok &= bool(flag)
    print(f"{'OK ' if flag else 'BAD'}  {label:40} {detail}")

bits = make_payload(FP)
for label, pcm, depth in CASES:
    channels = pcm.shape[1]
    (tmp / "in.raw").write_bytes(np.ascontiguousarray(pcm).tobytes())
    subprocess.run(["node", str(ROOT / "tests" / "js" / "audiomark_cli.js"), str(tmp / "in.raw"), str(tmp / "out.raw"),
                    str(channels), str(FP), str(KEY), str(depth)], check=True, capture_output=True)
    js = np.frombuffer((tmp / "out.raw").read_bytes(), dtype=np.int16).reshape(-1, channels)
    py = aw.embed(pcm, bits, KEY, depth)
    same = js.shape == py.shape == pcm.shape and np.array_equal(js, py)
    changed = int((py != pcm).sum())
    detail = f"{len(pcm)} samples x {channels}, {changed} changed" if same else \
        f"shapes js {js.shape} py {py.shape}; differing samples: {int((js != py).sum()) if js.shape == py.shape else '?'}"
    if depth == 0.0:
        same = same and changed == 0
    report(same, label, detail)

# the detector reads the JS output (the long case)
(tmp / "in.raw").write_bytes(long.tobytes())
subprocess.run(["node", str(ROOT / "tests" / "js" / "audiomark_cli.js"), str(tmp / "in.raw"), str(tmp / "out.raw"), "2", str(FP), str(KEY), "1"], check=True, capture_output=True)
js = np.frombuffer((tmp / "out.raw").read_bytes(), dtype=np.int16).reshape(-1, 2)
best = aw.detect(aw.frame_band_energies(js.mean(axis=1).astype(np.float32) / 32768), KEY)[0]
report(best["fingerprint"] == FP, "detector on the JS output", f"fingerprint {best['fingerprint']} (want {FP}), strength {best['strength']:.1f}")

print("all match" if ok else "MISMATCH")
sys.exit(0 if ok else 1)
