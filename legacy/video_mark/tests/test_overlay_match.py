# -----
# The JS embedder must produce the SAME overlay as Python, byte for byte.
#   python tests\test_overlay_match.py
#
# Checks, in order: PRNG stream, owner shuffle, then the full overlay (raw doubles AND the
# yuv420p bytes that ffmpeg blends in) for several sizes, keys, alphas, with and without a
# masking strength map.
# -----
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "core"))
from prng import Xoshiro128, shuffled_owners               # noqa: E402
from fast_video import make_watermark_image                # noqa: E402
from partial_video import write_watermark_file             # noqa: E402
from watermark import MID                                  # noqa: E402
from payload import fingerprint                            # noqa: E402

CLI = str(ROOT / "tests" / "js" / "overlay_cli.js")
ok = True


def report(flag, label, detail=""):
    global ok
    ok &= flag
    print(f"{'OK ' if flag else 'BAD'}  {label:52} {detail}")


def node(*args):
    return subprocess.run(["node", CLI, *map(str, args)], capture_output=True, text=True, check=True,
                          encoding="utf-8").stdout


# slot order assumption used by embedder.js
report(np.argwhere(MID).tolist() == [[0, 2], [0, 3], [1, 1], [1, 2], [2, 0], [2, 1], [3, 0]], "MID slot order")

# 1. raw PRNG stream, including a key above 32 bits
for key, stream in [(1234, 0), (1234, 1), (0, 0), (2 ** 32 - 1, 1), (0x1_0000_ABCD, 0)]:
    rng = Xoshiro128(key, stream)
    py = [rng.next_u32() for _ in range(1000)]
    js = [int(x) for x in node("prng", key, stream, 1000).split()]
    report(py == js, f"prng key={key} stream={stream}", f"first={py[0]}")

# 2. owner shuffle
py = shuffled_owners(1234, 5600, 112)                    # 5600 = 50 x 112: every bit gets 50 slots
js = [int(x) for x in node("owners", 1234, 5600, 112).split()]
report(py == js and set(np.bincount(py)) == {50}, "owners key=1234 n=5600 bits=112", "identical, 50 slots per bit")

# 3. full overlay (fingerprints: hashed usernames and the two extremes)
cases = [
    # W, H, fingerprint, key, alpha, masked
    (1280, 720, fingerprint("tsitseluk1"), 1234, 20.0, False),
    (1280, 720, fingerprint("tsitseluk1"), 1234, 20.0, True),
    (1280, 720, fingerprint("jane.doe"), 98765, 7.5, True),
    (1920, 1080, 0, 1234, 20.0, True),
    (640, 360, 2 ** 30 - 1, 1, 5.0, False),
    (1288, 724, fingerprint("x"), 2 ** 40 + 7, 20.0, True),   # not a multiple of 8: border stays 0
]
tmp = Path(tempfile.mkdtemp(prefix="am_overlay_"))
for i, (W, H, fp, key, alpha, masked) in enumerate(cases):
    identity = fp
    strength = None
    extra = []
    if masked:
        rng = np.random.default_rng(i)
        strength = np.clip(rng.uniform(0.2, 1.3, size=(H // 8, W // 8)), 0.35, 1.0)
        spath = tmp / f"strength{i}.f64"
        strength.astype("<f8").tofile(spath)
        extra = [spath]
    out_js = tmp / f"js{i}.yuv"
    msg = node("overlay", W, H, identity, key, alpha, out_js, *extra).strip()

    t0 = time.time()
    wm = make_watermark_image(W, H, identity, key, alpha, strength)
    py_ms = (time.time() - t0) * 1000
    out_py = tmp / f"py{i}.yuv"
    write_watermark_file(wm, out_py, W, H)

    js_f64 = np.fromfile(str(out_js) + ".f64", dtype="<f8").reshape(H, W)
    same_doubles = np.array_equal(wm, js_f64)
    py_bytes, js_bytes = out_py.read_bytes(), out_js.read_bytes()
    same_bytes = py_bytes == js_bytes
    ndiff = sum(a != b for a, b in zip(py_bytes, js_bytes)) if not same_bytes else 0
    label = f"overlay {W}x{H} fp={fp} key={key} a={alpha:g}{' masked' if masked else ''}"
    report(same_doubles and same_bytes and len(py_bytes) == len(js_bytes), label,
           f"doubles={'identical' if same_doubles else f'max|d|={np.abs(wm - js_f64).max():.3g}'} "
           f"bytes={'identical' if same_bytes else f'{ndiff} differ'}  js: {msg}, py: {py_ms:.0f} ms")

print("\nall match" if ok else "\nMISMATCH")
sys.exit(0 if ok else 1)
