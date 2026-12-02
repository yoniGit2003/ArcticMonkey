# -----
# Step 4a: test the ID -> bits -> ID pipeline on its own, no images yet.
# We flip bits on purpose (like the watermark detector getting some bits wrong)
# and check that Hamming fixes them, and that the CRC refuses when it can't.
# -----
from payload import make_payload, read_payload, PAYLOAD_BITS

STUDENT_ID = 213633928

bits = make_payload(STUDENT_ID)
print("Payload length:", PAYLOAD_BITS, "bits")
print("Payload:", "".join(str(b) for b in bits))
print()


def flip(bits, positions):
    out = list(bits)
    for p in positions:
        out[p] ^= 1
    return out


tests = {
    "no errors":                      [],
    "1 wrong bit":                    [5],
    "3 wrong bits, different groups": [2, 20, 50],
    "10 wrong bits, one per group":   [3, 10, 17, 24, 31, 38, 45, 52, 59, 66],
    "2 wrong bits in SAME group":     [0, 1],
    "my test":                        [3,7,14]
}

for name, positions in tests.items():
    result, fixed = read_payload(flip(bits, positions))
    if result is None:
        verdict = "UNREADABLE (CRC refused)"
    elif result == STUDENT_ID:
        verdict = "correct"
    else:
        verdict = "WRONG ID!"
    print(f"{name:<34} fixed {fixed:>2} groups -> {result}  {verdict}")