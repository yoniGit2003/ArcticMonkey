# -----
# Node vs Python: same normalisation, same 30-bit fingerprint, same 112 payload bits,
# both round-trip, both reject empty usernames; Hamming repairs, CRC rejects.
#   python tests\test_payload_match.py
# -----
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "core"))
from payload import (PAYLOAD_BITS, FP_BITS, fingerprint, make_payload, normalize_username,  # noqa: E402
                     read_payload)

IDENTITIES = [
    "tsitseluk1",
    "unified\\tsitseluk1",                      # domain prefix stripped
    "  Unified\\TSitseluk1@MAIL.tau.ac.il ",   # + trim, lowercase, @domain stripped -> same fingerprint
    "tsitseluk1@tauex.tau.ac.il",               # domain does not matter -> same fingerprint
    "jane.doe@tauex.tau.ac.il",
    "a\\b\\c",                                  # only the last backslash counts
    "208123456",
    "ünïcödé user",                             # any characters are fine: it is only hashed
]
BAD = ["", "   ", "@mail.tau.ac.il", "unified\\"]
FPS = [0, 1, 2 ** 30 - 1, 287728706, 0x2AAAAAAA]
RESOLVE = {
    "unified\\tsitseluk1|tsitseluk1@mail.tau.ac.il": "tsitseluk1",
    "unified\\tsitseluk1|": "tsitseluk1",
    "|jdoe@tauex.tau.ac.il": "jdoe",
    "unified\\jdoe|other@x.y": "jdoe",          # userKey wins
    "|": None,
    "unified\\|": None,
}

assert normalize_username("  Unified\\TSitseluk1@MAIL.tau.ac.il ") == "tsitseluk1"
assert normalize_username("a\\b\\c") == "c"
assert len({fingerprint(s) for s in IDENTITIES[:4]}) == 1, "all spellings of tsitseluk1 must agree"
assert PAYLOAD_BITS == 112

args = IDENTITIES + BAD + [f"fp:{f}" for f in FPS] + [f"user:{k}" for k in RESOLVE]
js = subprocess.run(["node", str(ROOT / "tests" / "js" / "payload_cli.js"), *args],
                    capture_output=True, text=True, check=True, encoding="utf-8").stdout.rstrip("\n").split("\n")
assert len(js) == len(args), js
it = iter(js)

ok = True
def report(flag, label, detail=""):
    global ok
    ok &= flag
    print(f"{'OK ' if flag else 'BAD'}  {label:46} {detail}")

for case in IDENTITIES:
    fp = fingerprint(case)
    bits = "".join(map(str, make_payload(fp)))
    back, _ = read_payload(make_payload(fp))
    js_fp, js_bits, js_back = next(it).split(" ")
    report(int(js_fp) == fp == back == int(js_back) and js_bits == bits and 0 <= fp < 2 ** FP_BITS,
           repr(case), f"-> {normalize_username(case)!r} fp={fp}")

for case in BAD:
    err = None
    try:
        fingerprint(case)
    except ValueError as e:
        err = str(e)
    report(err is not None and next(it).startswith("ERROR"), repr(case), f"rejected: {err}")

for fp in FPS:
    report(next(it) == "".join(map(str, make_payload(fp))), f"payload of fingerprint {fp}", "identical bits")

for case, want in RESOLVE.items():
    line = next(it)
    if want is None:
        report(line.startswith("ERROR"), "resolve " + case, line)
    else:
        name, fp, bits = line.split(" ")
        report(name == want and int(fp) == fingerprint(want) and bits == "".join(map(str, make_payload(want))),
               "resolve " + case, f"-> {name} fp={fp}")

bits = make_payload("tsitseluk1")
flipped = [b ^ (1 if i % 7 == 3 else 0) for i, b in enumerate(bits)]
report(read_payload(flipped) == (fingerprint("tsitseluk1"), PAYLOAD_BITS // 7), "1 flip in every group of 7", "repaired")
flipped[0] ^= 1; flipped[1] ^= 1
report(read_payload(flipped)[0] is None, "2 flips in one group", "unreadable (CRC)")

print(f"\nPAYLOAD_BITS = {PAYLOAD_BITS}")
print("all match" if ok else "MISMATCH")
sys.exit(0 if ok else 1)
