# -----
# Step 3: attack the watermark and see if the bit survives.
# Each attack imitates something that happens to a leaked video
# (compression, resizing, noise, brightness change). After each one we run the detector.
# Bit survives = score is still clearly positive (we hid a 1).
# -----
import cv2
import numpy as np
from pathlib import Path
from watermark import embed_bit, detect_bit, LOW, HIGH

PROJECT = Path(__file__).resolve().parent.parent
KEY = 1234
ALPHA = 10.0

cap = cv2.VideoCapture(str(PROJECT / "test_media" / "test.mp4"))
ok, frame = cap.read()
gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY).astype(np.float64)

wm = embed_bit(gray, bit=1, key=KEY, alpha=ALPHA)
psnr = 10 * np.log10(255 ** 2 / np.mean((wm - gray) ** 2))
print(f"Band {LOW}..{HIGH}, ALPHA {ALPHA}  ->  PSNR {psnr:.1f} dB\n")


# ---------- the attacks ----------
def jpeg(img, quality):
    ok, buf = cv2.imencode(".jpg", img.astype(np.uint8), [cv2.IMWRITE_JPEG_QUALITY, quality])
    return cv2.imdecode(buf, cv2.IMREAD_GRAYSCALE).astype(np.float64)

def resize_half(img):
    H, W = img.shape
    small = cv2.resize(img, (W // 2, H // 2), interpolation=cv2.INTER_AREA)
    return cv2.resize(small, (W, H), interpolation=cv2.INTER_LINEAR)

def add_noise(img, sigma):
    rng = np.random.default_rng(0)
    return np.clip(img + rng.normal(0, sigma, img.shape), 0, 255)

def brighter(img, amount):
    return np.clip(img + amount, 0, 255)


attacks = {
    "no attack":          lambda x: x,
    "JPEG quality 90":    lambda x: jpeg(x, 90),
    "JPEG quality 70":    lambda x: jpeg(x, 70),
    "JPEG quality 50":    lambda x: jpeg(x, 50),
    "JPEG quality 30":    lambda x: jpeg(x, 30),
    "resize to half":     resize_half,
    "noise (sigma 5)":    lambda x: add_noise(x, 5),
    "brightness +20":     lambda x: brighter(x, 20),
}

print(f"{'attack':<20}{'original':>10}{'watermarked':>14}   result")
for name, attack in attacks.items():
    s_orig = detect_bit(attack(gray), KEY)
    s_wm = detect_bit(attack(wm), KEY)
    result = "bit 1 OK" if s_wm > 0.5 else "LOST"
    print(f"{name:<20}{s_orig:>+10.3f}{s_wm:>+14.3f}   {result}")