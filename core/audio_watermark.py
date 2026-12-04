# -----
# The audio watermark. Same payload, same seeded PRNG, same CRC rule as the video mark; only the
# place where the bits are hidden is different.
#
# Where: the speech band, 1-8 kHz, cut into "tiles" of 172 Hz x 93 ms.
# How:   every tile is made a tiny bit louder or quieter (+-depth dB) following the secret +1/-1
#        pattern; every tile belongs to one of the 112 payload bits (the owner shuffle).
#        The pattern repeats every 256 tiles (23.8 s).
#
# Why loudness and not added noise: a change of gain is proportional to what is already there,
# so it is automatically strong under loud speech and nothing in silence (and a gate turns it
# off completely near the noise floor). It also survives what codecs do at low bitrates (they
# keep the energy of each band but not the exact waveform) and it does not need sample-exact
# alignment: the detector only has to be within a few ms.
#
# EMBEDDING works on blocks of 1024 tiles (95 s) that do not depend on each other, so the
# extension can do them in parallel and never needs the whole lecture in memory. The noise floor
# is measured per block. embed_block() must give the same int16 samples as
# extension/lib/audiomark.js bit for bit (tests/test_audio_match.py), so it uses only + - * /
# and sqrt in a fixed order: its own FFT, log and exp, no library maths.
#
# DETECTING: measure the level (dB) of every tile, subtract what its 8 neighbours predict
# (speech is smooth, the mark is not), multiply by the secret pattern and add up over the whole
# file. The file may have been cut anywhere: all 2048 positions inside the repeating pattern are
# tried. A fingerprint is reported only if the CRC-32 passes.
# -----
import math
from functools import lru_cache

import numpy as np

import prng
from payload import PAYLOAD_BITS, read_payload

FS = 44100                  # what Panopto serves; the tile grid is defined in samples
N, HOP = 1024, 512          # analysis window 23 ms, half overlapped
K = 8                       # frames per tile            -> 93 ms
BAND_BINS = 4               # FFT bins per band          -> 172 Hz
FIRST_BIN = 23              # 990 Hz
N_BANDS = 40                # ... up to bin 183 = 7.9 kHz
PERIOD = 256                # tiles before the pattern repeats (23.8 s)
SLOTS = PERIOD * N_BANDS
LAST_BIN = FIRST_BIN + N_BANDS * BAND_BINS

BLOCK_TILES = 1024          # tiles per block (4 pattern periods, 95.1 s)
BLOCK_FRAMES = BLOCK_TILES * K
BLOCK = BLOCK_FRAMES * HOP  # samples per block = 4096 AAC frames

FLOOR_PCT, PEAK_PCT, RANGE_DB = 10, 95, 60.0   # see _floor_db()
GATE_LO, GATE_SPAN = 3.0, 9.0   # mark fades in from floor+3 dB to full depth at floor+12 dB
CLIP_DB = 6.0               # detector: ignore surprises bigger than this (onsets, clicks)
EPS = 1e-7

LN2 = 0.6931471805599453
INV_LN10 = 0.4342944819032518
LN10_OVER_20 = 0.11512925464970229
SQRT_HALF = 0.7071067811865476


# ---------- the secret tables (shared PRNG, same calls as the video mark) ----------
@lru_cache(maxsize=8)
def slot_tables(key):
    """(pattern +1/-1, owner bit) for every slot, both shaped (PERIOD, N_BANDS)."""
    pattern = np.array(prng.pattern(int(key), SLOTS)).reshape(PERIOD, N_BANDS)
    owners = np.array(prng.shuffled_owners(int(key), SLOTS, PAYLOAD_BITS)).reshape(PERIOD, N_BANDS)
    return pattern, owners


def slot_signs(bits, key):
    """+1 = make this tile louder, -1 = quieter."""
    pattern, owners = slot_tables(key)
    return pattern * np.where(np.array(bits)[owners] == 1, 1.0, -1.0)


# =====================================================================================
# Deterministic maths for the embedder (mirrors extension/lib/audiomark.js line by line)
# =====================================================================================
def _unit_roots(m):
    """cos and sin of 2*pi*k/m for k < m, from half-angle square roots and products only."""
    c, s = [0.0] * m, [0.0] * m
    c[0], s[0] = 1.0, 0.0
    c[m // 2], s[m // 2] = -1.0, 0.0
    c[m // 4], s[m // 4] = 0.0, 1.0
    k = m // 8
    while k >= 1:
        c[k] = math.sqrt((1.0 + c[2 * k]) / 2.0)
        s[k] = s[2 * k] / (2.0 * c[k])
        k //= 2
    for k in range(1, m):
        low = k & -k
        if low != k:
            a = k - low
            c[k] = c[a] * c[low] - s[a] * s[low]
            s[k] = s[a] * c[low] + c[a] * s[low]
    return np.array(c), np.array(s)


_COS, _SIN = _unit_roots(4 * N)
WINDOW = _SIN[2 * np.arange(N) + 1]          # sin(pi*(n+0.5)/N); squares overlap-add to 1
_REV = np.array([int(format(i, "010b")[::-1], 2) for i in range(N)])
_LOW = np.arange(FIRST_BIN, LAST_BIN)        # the band's bins, and their mirror images N-k
_BAND = np.concatenate([_LOW, N - _LOW])     # (a 2-channel frame is transformed as left + i*right)


def _fft(re, im, inverse):
    """Radix-2 FFT of every row (frames, N). Not scaled. Returns new arrays."""
    re, im = re[:, _REV], im[:, _REV]
    frames = len(re)
    size = 2
    while size <= N:
        half, step = size // 2, N // size
        idx = 4 * step * np.arange(half)
        c, w = _COS[idx], (_SIN[idx] if inverse else -_SIN[idx])
        r, i = re.reshape(frames, N // size, size), im.reshape(frames, N // size, size)
        ra, rb, ia, ib = r[:, :, :half], r[:, :, half:], i[:, :, :half], i[:, :, half:]
        xr = rb * c - ib * w
        xi = rb * w + ib * c
        rb[...] = ra - xr
        ib[...] = ia - xi
        ra += xr
        ia += xi
        size *= 2
    return re, im


def det_log10(x):
    """log10 of positive numbers with a fixed recipe (frexp + atanh series)."""
    m, e = np.frexp(x)
    small = m < SQRT_HALF
    m = np.where(small, m * 2.0, m)
    e = np.where(small, e - 1, e).astype(np.float64)
    s = (m - 1.0) / (m + 1.0)
    s2 = s * s
    p = 1.0 / 21.0
    for d in (19.0, 17.0, 15.0, 13.0, 11.0, 9.0, 7.0, 5.0, 3.0):
        p = p * s2 + 1.0 / d
    p = p * s2 + 1.0
    return (e * LN2 + 2.0 * s * p) * INV_LN10


def det_expm1(x):
    """exp(x) - 1 for small |x| with a fixed recipe (Taylor, Horner form)."""
    p = 1.0
    for j in range(18, 1, -1):
        p = 1.0 + x * p / j
    return x * p


def _floor_db(E):
    """Per band, from this block's tile energies: the level it is below 10% of the time (room
    noise), but never more than 60 dB under its speech peaks (a muted / gated microphone gives
    true silence, and then the 10% level means nothing)."""
    v = np.sort(E, axis=0)
    nt = len(v)
    lo = 10.0 * det_log10(v[(nt - 1) * FLOOR_PCT // 100] + EPS)
    hi = 10.0 * det_log10(v[(nt - 1) * PEAK_PCT // 100] + EPS)
    return np.maximum(lo, hi - RANGE_DB)


def n_blocks(total):
    """How many blocks a stream of `total` samples has."""
    return max(1, -(-(total + HOP) // BLOCK))


def block_input_range(b, total):
    """Samples [start, end) that embed_block(b) needs."""
    return max(0, b * BLOCK - HOP), min(total, (b + 1) * BLOCK)


def embed_block(pcm, b, signs, depth_db, chunk=512):
    """Watermark block b.

    pcm:   int16 (n, channels<=2): the samples block_input_range(b, total) of the stream.
    signs: slot_signs(bits, key).
    Returns int16 samples for the stream range [start, min(end, (b+1)*BLOCK - HOP)): the blocks'
    outputs put one after the other are the watermarked stream. Where nothing is marked the
    samples come back untouched.
    """
    n, channels = pcm.shape
    start = max(0, b * BLOCK - HOP)
    end = start + n
    nf = min(BLOCK_FRAMES, -(-end // HOP) + 1 - b * BLOCK_FRAMES)       # frames of this block
    nt = -(-nf // K)                                                     # tiles (the last may be short)
    lead = start - (b * BLOCK - HOP)                                     # HOP zeros before sample 0 in block 0
    xi16 = np.zeros(((nt * K + 1) * HOP, 2))
    xi16[lead:lead + n, :channels] = pcm
    x = xi16 / 32768.0

    # pass 1: spectra of the band, energy of every tile
    Zr = np.zeros((nt * K, len(_BAND)))
    Zi = np.zeros_like(Zr)
    e = np.zeros((nt * K, N_BANDS))
    for a in range(0, nf, chunk):
        z = min(nf, a + chunk)
        fr = np.lib.stride_tricks.sliding_window_view(x[a * HOP:(z + 1) * HOP], N, axis=0)[::HOP]   # (frames, 2, N)
        re, im = _fft(fr[:, 0, :] * WINDOW, fr[:, 1, :] * WINDOW, False)
        Zr[a:z], Zi[a:z] = re[:, _BAND], im[:, _BAND]
        both = (re[:, _LOW] * re[:, _LOW] + im[:, _LOW] * im[:, _LOW]) + (re[:, N - _LOW] * re[:, N - _LOW] + im[:, N - _LOW] * im[:, N - _LOW])
        for j in range(BAND_BINS):
            e[a:z] += both[:, j::BAND_BINS]
    E = np.zeros((nt, N_BANDS))
    for f in range(K):
        E += e[f::K]

    # the gate (psychoacoustic mask): 0 near the noise floor ... 1 under clear speech
    L = 10.0 * det_log10(E + EPS)
    m = np.clip((L - _floor_db(E) - GATE_LO) / GATE_SPAN, 0.0, 1.0)
    rows = (b * BLOCK_TILES + np.arange(nt)) % PERIOD
    gm1 = det_expm1(signs[rows] * (float(depth_db) * m * LN10_OVER_20))           # gain - 1 per tile and band
    gm1 = np.repeat(gm1, BAND_BINS, axis=1)
    gm1 = np.repeat(np.concatenate([gm1, gm1], axis=1), K, axis=0)                # per frame and stored bin
    if nf == BLOCK_FRAMES:
        gm1[BLOCK_FRAMES - 1] = 0.0          # the last frame of a block carries nothing: blocks stay independent

    # pass 2: what the gain adds, back to samples, overlap-added
    acc = np.zeros(((nt * K + 1) * HOP, 2))
    for a in range(0, nf, chunk):
        z = min(nf, a + chunk)
        re, im = np.zeros((z - a, N)), np.zeros((z - a, N))
        re[:, _BAND], im[:, _BAND] = gm1[a:z] * Zr[a:z], gm1[a:z] * Zi[a:z]
        re, im = _fft(re, im, True)
        d = np.stack([re * (1.0 / N) * WINDOW, im * (1.0 / N) * WINDOW], axis=2)  # (frames, N, 2)
        seg = acc[a * HOP:(z + 1) * HOP].reshape(z - a + 1, HOP, 2)
        seg[:-1] += d[:, :HOP]
        seg[1:] += d[:, HOP:]

    y = np.clip(np.floor(xi16 + acc * 32768.0 + 0.5), -32768.0, 32767.0).astype(np.int16)
    out_end = min(end, (b + 1) * BLOCK - HOP)
    return y[lead:lead + (out_end - start), :channels]


def embed(pcm, bits, key, depth_db):
    """Watermark a whole int16 (n, channels) array (for tests and short clips)."""
    signs = slot_signs(bits, key)
    out = []
    for b in range(n_blocks(len(pcm))):
        a, z = block_input_range(b, len(pcm))
        out.append(embed_block(pcm[a:z], b, signs, depth_db))
    return np.concatenate(out)


# =====================================================================================
# Detecting (tolerant by design: ordinary numpy maths)
# =====================================================================================
def frames_of(buf):
    """Samples (len,) -> overlapping frames (frames, N), one every HOP."""
    return np.lib.stride_tricks.sliding_window_view(buf, N, axis=0)[::HOP]


def frame_band_energies(x, block=8192):
    """Mono samples of a whole file -> band energies of every frame (frames, N_BANDS).
    Frame i covers samples (i-1)*HOP .. (i+1)*HOP, exactly like the embedder."""
    n_frames = -(-len(x) // HOP) + 1
    out = np.zeros((n_frames, N_BANDS), dtype=np.float32)
    scale = 1 / 32768 if x.dtype == np.int16 else 1.0
    window = WINDOW.astype(np.float32)
    for a in range(0, n_frames, block):
        b = min(n_frames, a + block)
        lo, hi = (a - 1) * HOP, b * HOP
        seg = np.asarray(x[max(lo, 0):min(hi, len(x))], dtype=np.float32) * scale
        seg = np.pad(seg, (max(0, -lo), max(0, hi - len(x))))
        P = np.fft.rfft(frames_of(seg) * window, axis=-1)[:, FIRST_BIN:LAST_BIN]
        out[a:b] = (P.real ** 2 + P.imag ** 2).reshape(len(P), N_BANDS, BAND_BINS).sum(axis=2)
    return out


def tile_levels(BE):
    """Band energies of K*t frames -> level in dB of every tile (t, N_BANDS)."""
    t = len(BE) // K
    return 10 * np.log10(BE[:t * K].reshape(t, K, N_BANDS).sum(axis=1) + EPS)


def noise_floors(L):
    """The detector's own estimate over the whole file (same rule as _floor_db)."""
    return np.maximum(np.percentile(L, FLOOR_PCT, axis=0), np.percentile(L, PEAK_PCT, axis=0) - RANGE_DB)


def gate(L, floors):
    return np.clip((L - floors - GATE_LO) / GATE_SPAN, 0.0, 1.0)


def _surprise(L):
    """Tile level minus the best linear guess from its 8 neighbours (in time and frequency)."""
    L = L - L.mean(axis=0)
    t, nb = L.shape
    Lp = np.pad(L, 1, mode="edge")
    A = np.stack([Lp[1 + i:1 + i + t, 1 + j:1 + j + nb]
                  for i in (-1, 0, 1) for j in (-1, 0, 1) if (i, j) != (0, 0)], axis=-1).reshape(-1, 8)
    y = L.reshape(-1)
    coef = np.linalg.lstsq(A[::5], y[::5], rcond=None)[0]
    return (y - A @ coef).reshape(t, nb)


def _folded(BE, r):
    """Tiles starting at frame r: what every slot of the pattern period collected (sum, power)."""
    L = tile_levels(BE[r:])
    if len(L) < 3:
        return np.zeros((PERIOD, N_BANDS)), np.zeros((PERIOD, N_BANDS))
    c = gate(L, noise_floors(L)) * np.clip(_surprise(L), -CLIP_DB, CLIP_DB)
    c = np.pad(c, ((0, -len(c) % PERIOD), (0, 0))).reshape(-1, PERIOD, N_BANDS)
    return c.sum(axis=0), (c ** 2).sum(axis=0)


def detect(BE, key, shifts=None, top=8):
    """Find the mark wherever the file starts inside the 23.8 s pattern.

    Tries every tile phase r (0..7 frames) and every tile shift q (0..255): 2048 positions, or
    only `shifts` = [(r, q), ...]. Returns the `top` strongest as dicts, strongest first:
      {r, q, offset_s: where in the pattern the file starts, fingerprint or None, fixed,
       z: 112 scores (positive -> 1), strength: mean |z| (about 1 when nothing is there)}
    The fingerprint is read (CRC-checked) for those top candidates only.
    """
    pattern, owners = slot_tables(key)
    flat_owners = owners.ravel()
    wanted = {}
    for r, q in (shifts if shifts is not None else [(r, q) for r in range(K) for q in range(PERIOD)]):
        wanted.setdefault(r, []).append(q)
    found = []
    for r, qs in wanted.items():
        total, power = _folded(BE, r)
        for q in qs:
            t, p = np.roll(total, q, axis=0), np.roll(power, q, axis=0)      # file tile i = pattern row i+q
            score = np.bincount(flat_owners, weights=(pattern * t).ravel(), minlength=PAYLOAD_BITS)
            noise = np.bincount(flat_owners, weights=p.ravel(), minlength=PAYLOAD_BITS)
            z = score / np.sqrt(noise + 1e-12)
            found.append((float(np.abs(z).mean()), r, q, z))
    found.sort(key=lambda f: -f[0])
    results = []
    for strength, r, q, z in found[:top]:
        fp, fixed = read_payload([1 if s > 0 else 0 for s in z])
        results.append({"r": r, "q": q, "offset_s": ((K * q - r) % (K * PERIOD)) * HOP / FS,
                        "fingerprint": fp, "fixed": fixed, "z": z, "strength": strength})
    return results
