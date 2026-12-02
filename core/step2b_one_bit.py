# -----
# Hide one bit in an image using spread spectrum in the 8x8 block DCT.
# A secret +-1 pattern is added to (bit 1) or subtracted from (bit 0) the middle frequencies.
# Detection = correlate with the same pattern: image content averages to ~0, the watermark doesn't.
# -----
import cv2
import numpy as np
from scipy.fft import dctn, idctn
from pathlib import Path

PROJECT = Path(__file__).resolve().parent.parent

# ---------- settings ----------
KEY = 1235        # secret key: same key = same pattern
ALPHA = 20.0       # watermark strength
BIT = 1           # the bit we hide (0 or 1)

# ---------- load one frame as grayscale ----------
cap = cv2.VideoCapture(str(PROJECT / "test_media" / "test.mp4"))
ok, frame = cap.read()
gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY).astype(np.float64)
H, W = gray.shape

# ---------- split into 8x8 blocks and DCT each one ----------
def to_blocks(img):
    return img.reshape(H // 8, 8, W // 8, 8).transpose(0, 2, 1, 3)

def from_blocks(blocks):
    return blocks.transpose(0, 2, 1, 3).reshape(H, W)

blocks = to_blocks(gray)
C = dctn(blocks, axes=(2, 3), norm="ortho")

# ---------- pick the middle frequencies in every block ----------
u, v = np.meshgrid(np.arange(8), np.arange(8))
MID = (u + v >= 3) & (u + v <= 6)
print("Middle coefficients per block:", MID.sum())

# ---------- secret +-1 pattern ----------
rng = np.random.default_rng(KEY)
pattern = rng.choice([-1.0, 1.0], size=C[..., MID].shape)
print("Total coefficients carrying the bit:", pattern.size)

# ---------- embed ----------
s = 1 if BIT == 1 else -1
C_wm = C.copy()
C_wm[..., MID] += ALPHA * s * pattern

wm = from_blocks(idctn(C_wm, axes=(2, 3), norm="ortho"))
wm = np.clip(np.round(wm), 0, 255)

# ---------- how visible is it? ----------
mse = np.mean((wm - gray) ** 2)
psnr = 10 * np.log10(255 ** 2 / mse)
print(f"PSNR: {psnr:.1f} dB")

# ---------- detect ----------
def detect(img):
    Cd = dctn(to_blocks(img), axes=(2, 3), norm="ortho")
    return np.mean(Cd[...,MID]*pattern)

print(f"Score on ORIGINAL image:     {detect(gray):+.3f}")
print(f"Score on WATERMARKED image:  {detect(wm):+.3f}")
print("Recovered bit:", 1 if detect(wm) > 0 else 0)

cv2.imwrite(str(PROJECT / "output" / "step2b_original.png"), gray.astype(np.uint8))
cv2.imwrite(str(PROJECT / "output" / "step2b_watermarked.png"), wm.astype(np.uint8))
diff = np.clip((wm - gray) * 20 + 128, 0, 255)
cv2.imwrite(str(PROJECT / "output" / "step2b_difference_x20.png"), diff.astype(np.uint8))