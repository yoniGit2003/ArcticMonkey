# -----
# Step 4b: hide a whole student ID (70 bits) in one frame, attack it, and read it back.
# Each bit gets its own scattered share of the slots and is read just like the single bit in step 2.
# Some bits may come out wrong after heavy attacks; Hamming fixes them and the CRC
# makes sure we never print a wrong ID.
# -----
import cv2
import numpy as np
from pathlib import Path
from watermark import embed_bits, detect_bits
from payload import make_payload, read_payload, PAYLOAD_BITS
from attacks import ATTACKS

PROJECT = Path(__file__).resolve().parent.parent
KEY = 1234
ALPHA = 10.0
STUDENT_ID = 208123456

cap = cv2.VideoCapture(str(PROJECT / "test_media" / "test.mp4"))
ok, frame = cap.read()
gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY).astype(np.float64)

hidden = make_payload(STUDENT_ID)                       # the 70 bits we hide
wm = embed_bits(gray, hidden, key=KEY, alpha=ALPHA)
psnr = 10 * np.log10(255 ** 2 / np.mean((wm - gray) ** 2))
print(f"Hiding ID {STUDENT_ID} as {PAYLOAD_BITS} bits, ALPHA {ALPHA} -> PSNR {psnr:.1f} dB\n")

print(f"{'attack':<20}{'wrong bits':>11}{'weakest score':>15}   result")
for name, attack in ATTACKS.items():
    scores = detect_bits(attack(wm), KEY, PAYLOAD_BITS)
    read = [1 if s > 0 else 0 for s in scores]                 # sign of each score = the bit
    wrong = sum(r != h for r, h in zip(read, hidden))          # how many came out wrong
    weakest = np.min(np.abs(scores))                           # the score closest to 0
    student, fixed = read_payload(read)
    result = f"ID {student}" if student is not None else "unreadable"
    print(f"{name:<20}{wrong:>11}{weakest:>15.2f}   {result}")

# Sanity check: an image WITHOUT a watermark should never produce an ID
student, _ = read_payload([1 if s > 0 else 0 for s in detect_bits(gray, KEY, PAYLOAD_BITS)])
print(f"\nNo watermark at all -> {student if student is not None else 'unreadable'}")