# -----
# 8x8 inverse DCT (orthonormal, the same transform as scipy's idctn(norm="ortho")), written
# as plain multiply-adds in a FIXED order so that JavaScript computes the identical doubles.
#
#   out[r, c] = sum_kr sum_kc  B[kr][r] * B[kc][c] * F[kr, kc]
#
# computed separably: tmp[kr, c] = sum over kc, then out[r, c] = sum over kr, both in
# ascending order. numpy's element-wise ops don't fuse or reorder, so this is bit-exact
# against a scalar loop with the same order (extension/lib/dct8.js).
#
# The 64 basis constants are literals shared by both files (generated once from
# s_k * cos(pi*k*(2n+1)/16), s_0 = 1/sqrt(8), s_k = 1/2).
# -----
import numpy as np

BASIS = np.array([
    [0.35355339059327373, 0.35355339059327373, 0.35355339059327373, 0.35355339059327373, 0.35355339059327373, 0.35355339059327373, 0.35355339059327373, 0.35355339059327373],
    [0.4903926402016152, 0.4157348061512726, 0.27778511650980114, 0.09754516100806417, -0.0975451610080641, -0.277785116509801, -0.4157348061512727, -0.4903926402016152],
    [0.46193976625564337, 0.19134171618254492, -0.19134171618254486, -0.46193976625564337, -0.4619397662556434, -0.19134171618254517, 0.191341716182545, 0.46193976625564326],
    [0.4157348061512726, -0.0975451610080641, -0.4903926402016152, -0.2777851165098011, 0.2777851165098009, 0.4903926402016152, 0.09754516100806439, -0.41573480615127256],
    [0.3535533905932738, -0.35355339059327373, -0.35355339059327384, 0.3535533905932737, 0.35355339059327384, -0.35355339059327334, -0.35355339059327356, 0.3535533905932733],
    [0.27778511650980114, -0.4903926402016152, 0.09754516100806415, 0.4157348061512728, -0.41573480615127256, -0.09754516100806401, 0.4903926402016153, -0.27778511650980076],
    [0.19134171618254492, -0.4619397662556434, 0.46193976625564326, -0.19134171618254495, -0.19134171618254528, 0.46193976625564337, -0.4619397662556432, 0.19134171618254478],
    [0.09754516100806417, -0.2777851165098011, 0.4157348061512728, -0.4903926402016153, 0.49039264020161527, -0.4157348061512725, 0.27778511650980076, -0.09754516100806429],
])


def idct_blocks(F, k_max=8):
    """F: (..., 8, 8) coefficients -> (..., 8, 8) pixels.
    k_max: only coefficient rows/cols < k_max can be non-zero (4 for our band), the rest are
    skipped. Skipping exact zeros does not change any result, it just saves time."""
    F = np.asarray(F, dtype=np.float64)
    tmp = np.zeros(F.shape, dtype=np.float64)                       # tmp[..., kr, c]
    for kc in range(k_max):
        for c in range(8):
            tmp[..., :k_max, c] += BASIS[kc, c] * F[..., :k_max, kc]
    out = np.zeros(F.shape, dtype=np.float64)                       # out[..., r, c]
    for kr in range(k_max):
        for r in range(8):
            out[..., r, :] += BASIS[kr, r] * tmp[..., kr, :]
    return out
