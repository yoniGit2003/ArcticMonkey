# -----
# This step checks that the DCT is safe to use for hiding the watermark.
#
# We take one frame, convert it to the DCT (how much of each stripe pattern is in the image),
# then convert it back. The difference from the original is ~1e-13, which is just rounding noise.
# That means the DCT loses nothing, so we can change values in the DCT and still get a normal image back.
#
# The DCT plot shows where the image "lives":
#   - Top-left (low frequencies): the big smooth shapes. Almost all the image is here,
#     so changing these values would make the watermark visible.
#   - Bottom-right (high frequencies): tiny fine detail. Compression (JPEG, YouTube)
#     throws this away first, so a watermark here would get erased.
#   - Middle frequencies: barely visible to the eye and mostly kept by compression.
#     This is where we'll put the watermark.
# -----

import cv2
import numpy as np
from scipy.fft import dctn, idctn
import matplotlib.pyplot as plt
from pathlib import Path


# Read the first frame of the test video
PROJECT = Path(__file__).resolve().parent.parent   # the arcticmonkey folder
cap = cv2.VideoCapture(str(PROJECT / "test_media" / "test.mp4"))
ok, frame = cap.read()

# Convert to grayscale and floating-point numbers (0-255)
gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY).astype(np.float64)
print("Image size:", gray.shape)

# Forward DCT, then inverse DCT straight back
D = dctn(gray, norm="ortho")
back = idctn(D, norm="ortho")
print("Max reconstruction error:", np.abs(back - gray).max())

# Show the image and its DCT side by side
plt.subplot(1, 2, 1)
plt.imshow(gray, cmap="gray")
plt.title("Image")
plt.subplot(1, 2, 2)
plt.imshow(np.log(np.abs(D) + 1), cmap="magma")
plt.title("DCT (log magnitude)")
plt.show()