# -----
# The watermark toolbox. Same method as step 2b, wrapped in functions so every
# later step can just import embed_bit / detect_bit instead of copy-pasting.
# -----
from functools import lru_cache

import numpy as np
from scipy.fft import dctn, idctn

import prng

# Which frequencies carry the watermark: every (u, v) in the 8x8 block with LOW <= u+v <= HIGH
LOW, HIGH = 2, 3
_u, _v = np.meshgrid(np.arange(8), np.arange(8))
MID = (_u + _v >= LOW) & (_u + _v <= HIGH)


def to_blocks(img):
    H, W = img.shape
    return img.reshape(H // 8, 8, W // 8, 8).transpose(0, 2, 1, 3)


def from_blocks(blocks):
    nbr, nbc = blocks.shape[:2]
    return blocks.transpose(0, 2, 1, 3).reshape(nbr * 8, nbc * 8)


@lru_cache(maxsize=16)
def _pattern_cached(key, shape):
    return np.array(prng.pattern(key, int(np.prod(shape)))).reshape(shape)


def make_pattern(key, shape):
    """+1/-1 for every slot, from the shared seeded PRNG (identical in the extension)."""
    return _pattern_cached(int(key), tuple(shape))


def embed_bit(gray, bit, key, alpha=3.0):
    """Hide one bit in a grayscale image. Returns a new 0-255 image."""
    H, W = gray.shape
    H8, W8 = H // 8 * 8, W // 8 * 8          # ignore leftover pixels if size isn't a multiple of 8
    out = gray.astype(np.float64).copy()

    C = dctn(to_blocks(out[:H8, :W8]), axes=(2, 3), norm="ortho")
    pattern = make_pattern(key, C[..., MID].shape)
    s = 1 if bit == 1 else -1
    C[..., MID] += alpha * s * pattern

    out[:H8, :W8] = from_blocks(idctn(C, axes=(2, 3), norm="ortho"))
    return np.clip(np.round(out), 0, 255)


def detect_bit(gray, key):
    """Correlation score: about +alpha for bit 1, -alpha for bit 0, ~0 if no watermark."""
    H, W = gray.shape
    H8, W8 = H // 8 * 8, W // 8 * 8
    C = dctn(to_blocks(gray[:H8, :W8].astype(np.float64)), axes=(2, 3), norm="ortho")
    pattern = make_pattern(key, C[..., MID].shape)
    return np.mean(C[..., MID] * pattern)

# ---------- many bits (step 4b) ----------
@lru_cache(maxsize=16)
def _owners_cached(key, shape, n_bits):
    return np.array(prng.shuffled_owners(key, int(np.prod(shape)), n_bits)).reshape(shape)


def make_owners(key, shape, n_bits):
    """Decide which bit each slot belongs to: an even share for every bit, randomly scattered
    (a second stream of the same seeded PRNG)."""
    return _owners_cached(int(key), tuple(shape), int(n_bits))


def embed_bits(gray, bits, key, alpha=3.0):
    """Hide a list of bits. Each bit gets its own scattered share of the slots."""
    H, W = gray.shape
    H8, W8 = H // 8 * 8, W // 8 * 8
    out = gray.astype(np.float64).copy()

    C = dctn(to_blocks(out[:H8, :W8]), axes=(2, 3), norm="ortho")
    shape = C[..., MID].shape
    pattern = make_pattern(key, shape)                  # secret up/down for every slot
    owners = make_owners(key, shape, len(bits))         # which bit every slot carries

    bits = np.array(bits)
    s = np.where(bits[owners] == 1, 1.0, -1.0)          # +1 where the slot's bit is 1, -1 where it's 0
    C[..., MID] += alpha * s * pattern

    out[:H8, :W8] = from_blocks(idctn(C, axes=(2, 3), norm="ortho"))
    return np.clip(np.round(out), 0, 255)


def detect_bits(gray, key, n_bits):
    """One score per bit: positive -> 1, negative -> 0."""
    H, W = gray.shape
    H8, W8 = H // 8 * 8, W // 8 * 8
    C = dctn(to_blocks(gray[:H8, :W8].astype(np.float64)), axes=(2, 3), norm="ortho")
    shape = C[..., MID].shape
    pattern = make_pattern(key, shape)
    owners = make_owners(key, shape, n_bits)

    products = C[..., MID] * pattern                    # every slot times its secret direction
    return np.array([products[owners == k].mean() for k in range(n_bits)])