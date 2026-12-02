# -----
# The attacks from step 3, in their own file so any step can import them.
# Each one imitates something that can happen to a leaked video.
# -----
import cv2
import numpy as np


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


ATTACKS = {
    "no attack":          lambda x: x,
    "JPEG quality 90":    lambda x: jpeg(x, 90),
    "JPEG quality 70":    lambda x: jpeg(x, 70),
    "JPEG quality 50":    lambda x: jpeg(x, 50),
    "JPEG quality 30":    lambda x: jpeg(x, 30),
    "resize to half":     resize_half,
    "noise (sigma 5)":    lambda x: add_noise(x, 5),
    "brightness +20":     lambda x: brighter(x, 20),
}