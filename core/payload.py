# -----
# Turns a user into the bits we hide, and detected bits back into a fingerprint.
#
#   username -> normalise -> SHA-256 -> top 30 bits  = the "fingerprint"
#   fingerprint (30) + CRC-32 (32) = 62 -> pad to 64 -> Hamming(7,4) -> 112 bits
#
# normalise: strip, lowercase, drop "DOMAIN\" and "@domain"  ("Unified\JDoe@tauex.tau.ac.il" -> "jdoe")
#
# The fingerprint is one-way: IT maps it back to a person with core/roster_lookup.py and the
# roster CSV. Hamming fixes 1 wrong bit per group of 7; the CRC then checks the result, so a
# badly damaged copy gives "unreadable" instead of somebody else's fingerprint.
#
# Must match extension/lib/payload.js bit for bit.
# -----
import hashlib
import zlib

FP_BITS = 30
CRC_BITS = 32


# ---------- number <-> list of bits ----------
def int_to_bits(n, width):
    """5, 4 -> [0, 1, 0, 1] (most significant bit first)"""
    return [(n >> (width - 1 - i)) & 1 for i in range(width)]


def bits_to_int(bits):
    n = 0
    for b in bits:
        n = (n << 1) | b
    return n


# ---------- username -> fingerprint ----------
def normalize_username(identity):
    """'  Unified\\JDoe@tauex.tau.ac.il ' -> 'jdoe'"""
    s = str(identity).strip().lower()
    if "@" in s:
        s = s.split("@", 1)[0]
    if "\\" in s:
        s = s.rsplit("\\", 1)[1]
    return s.strip()


def fingerprint(identity):
    """30-bit fingerprint of a username / e-mail / userKey. Raises ValueError for an empty name."""
    name = normalize_username(identity)
    if not name:
        raise ValueError("username is empty")
    digest = hashlib.sha256(name.encode("utf-8")).digest()
    return int.from_bytes(digest[:4], "big") >> (32 - FP_BITS)


def as_fingerprint(x):
    """Accept a fingerprint (int) or an identity (str) and return the fingerprint."""
    if isinstance(x, int):
        if not 0 <= x < 2 ** FP_BITS:
            raise ValueError(f"{x} is not a {FP_BITS}-bit fingerprint")
        return x
    return fingerprint(x)


# ---------- CRC-32 (detects errors, can't fix them) ----------
def crc(bits):
    """32-bit fingerprint of the bits (standard CRC-32, as in zip files and Ethernet)."""
    n_bytes = (len(bits) + 7) // 8
    return int_to_bits(zlib.crc32(bits_to_int(bits).to_bytes(n_bytes, "big")), CRC_BITS)


# ---------- Hamming(7,4) (fixes 1 wrong bit per group of 7) ----------
def hamming_encode(d):
    """4 data bits -> 7 bits: [p1, p2, d1, p3, d2, d3, d4]"""
    d1, d2, d3, d4 = d
    p1 = d1 ^ d2 ^ d4
    p2 = d1 ^ d3 ^ d4
    p3 = d2 ^ d3 ^ d4
    return [p1, p2, d1, p3, d2, d3, d4]


def hamming_decode(c):
    """7 bits -> (4 data bits, position that was fixed or 0 if none)"""
    c = list(c)
    s1 = c[0] ^ c[2] ^ c[4] ^ c[6]
    s2 = c[1] ^ c[2] ^ c[5] ^ c[6]
    s3 = c[3] ^ c[4] ^ c[5] ^ c[6]
    wrong_pos = s1 * 1 + s2 * 2 + s3 * 4
    if wrong_pos:
        c[wrong_pos - 1] ^= 1
    return [c[2], c[4], c[5], c[6]], wrong_pos


# ---------- the full pipeline ----------
def make_payload(fp):
    """fingerprint (int) or identity (str) -> 112 bits ready to hide"""
    data = int_to_bits(as_fingerprint(fp), FP_BITS)
    data = data + crc(data)                      # 62
    data = data + [0] * (-len(data) % 4)         # pad to a multiple of 4 -> 64
    out = []
    for i in range(0, len(data), 4):
        out += hamming_encode(data[i:i + 4])
    return out


def read_payload(bits):
    """112 detected bits -> (fingerprint or None if unreadable, number of groups fixed)"""
    data, fixed = [], 0
    for i in range(0, len(bits), 7):
        d, pos = hamming_decode(bits[i:i + 7])
        data += d
        fixed += 1 if pos else 0
    fp_bits = data[:FP_BITS]
    crc_bits = data[FP_BITS:FP_BITS + CRC_BITS]
    if crc(fp_bits) != crc_bits:
        return None, fixed
    return bits_to_int(fp_bits), fixed


def format_fingerprint(fp):
    return f"{fp} (0x{fp:08x})"


PAYLOAD_BITS = len(make_payload(0))              # 112
