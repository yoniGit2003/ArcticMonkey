# -----
# A small seeded random generator that gives the SAME numbers in Python and JavaScript.
#
# numpy's generator can't be reproduced in the browser, so both sides use xoshiro128**
# (4 x 32-bit state) seeded from the key with splitmix32. Everything is plain 32-bit
# integer arithmetic, which JavaScript can do exactly with Math.imul and >>> 0.
#
# Two "streams" per key:  stream 0 -> the +1/-1 pattern,  stream 1 -> the owner shuffle.
# Must match extension/lib/prng.js bit for bit.
# -----
MASK = 0xFFFFFFFF


def _rotl(x, k):
    return ((x << k) | (x >> (32 - k))) & MASK


def _splitmix32(state):
    """One step of splitmix32. Returns (new state, output)."""
    state = (state + 0x9E3779B9) & MASK
    z = state
    z = ((z ^ (z >> 16)) * 0x21F0AAAD) & MASK
    z = ((z ^ (z >> 15)) * 0x735A2D97) & MASK
    z = z ^ (z >> 15)
    return state, z


class Xoshiro128:
    def __init__(self, key, stream):
        key = int(key)
        lo, hi = key & MASK, (key >> 32) & MASK
        seed = (lo ^ _rotl(hi, 16) ^ ((int(stream) * 0x9E3779B9) & MASK)) & MASK
        s = []
        for _ in range(4):
            seed, out = _splitmix32(seed)
            s.append(out)
        if not any(s):                       # xoshiro must never start from all zeros
            s[0] = 1
        self.s = s

    def next_u32(self):
        s0, s1, s2, s3 = self.s
        result = (_rotl((s1 * 5) & MASK, 7) * 9) & MASK
        t = (s1 << 9) & MASK
        s2 ^= s0
        s3 ^= s1
        s1 ^= s2
        s0 ^= s3
        s2 ^= t
        s3 = _rotl(s3, 11)
        self.s = [s0, s1, s2, s3]
        return result

    def sign(self):
        """+1.0 or -1.0 from the top bit."""
        return 1.0 if self.next_u32() >> 31 else -1.0

    def below(self, n):
        """Integer in [0, n). (Tiny modulo bias, identical on both sides, irrelevant here.)"""
        return self.next_u32() % n


def pattern(key, n):
    """n values of +1.0 / -1.0 (stream 0)."""
    rng = Xoshiro128(key, 0)
    return [rng.sign() for _ in range(n)]


def shuffled_owners(key, n, n_bits):
    """[0,1,...,n_bits-1,0,1,...] of length n, shuffled with Fisher-Yates (stream 1)."""
    owners = [i % n_bits for i in range(n)]
    rng = Xoshiro128(key, 1)
    for i in range(n - 1, 0, -1):
        j = rng.below(i + 1)
        owners[i], owners[j] = owners[j], owners[i]
    return owners
