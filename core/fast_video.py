# -----
# Fast watermarking using linearity.
#
# The nudges we add in the DCT are the same for every frame (they only depend on the key,
# the ID and alpha). Since the inverse DCT is linear:
#       IDCT(frame recipe + nudges) = frame + IDCT(nudges)
# So we compute the "watermark image" W = IDCT(nudges) ONCE, and then just add W to the
# brightness of every frame. ffmpeg does that addition itself while re-encoding,
# so Python never touches the 180,000 frames.
# -----
import os
import subprocess
import numpy as np

from dct8 import idct_blocks
from watermark import MID, HIGH, from_blocks, make_pattern, make_owners
from payload import make_payload
from video_tools import FFMPEG


def make_watermark_image(W, H, fp, key, alpha, strength=None):
    """The watermark on its own: what embed_bits would add to ANY frame of size W x H.
    fp: a 30-bit fingerprint (int) or an identity string (hashed for you).
    Bit-exact with extension/lib/embedder.js (same PRNG, same IDCT operation order)."""
    H8, W8 = H // 8 * 8, W // 8 * 8
    bits = np.array(make_payload(fp))

    nudges = np.zeros((H8 // 8, W8 // 8, 8, 8))           # an all-zero recipe for every tile...
    shape = nudges[..., MID].shape
    pattern = make_pattern(key, shape)
    owners = make_owners(key, shape, len(bits))
    s = np.where(bits[owners] == 1, 1.0, -1.0)
    nudges[..., MID] = alpha * s * pattern                 # ...with only our nudges in it
    if strength is not None:
        nudges *= np.asarray(strength, dtype=np.float64)[:, :, None, None]   # weaker in flat tiles

    wm = np.zeros((H, W))
    wm[:H8, :W8] = from_blocks(idct_blocks(nudges, k_max=HIGH + 1))
    return wm


def watermark_video_fast(in_path, out_path, student_id, key, alpha, W, H):
    """Add the watermark image to the brightness of every frame, all inside ffmpeg."""
    wm = make_watermark_image(W, H, student_id, key, alpha)

    # Save W as one raw yuv420p frame: Y = W + 128 (so negative values fit in 0-255),
    # U and V = 128 (no color change). ffmpeg will loop this single frame forever.
    y_plane = np.clip(np.round(wm) + 128, 0, 255).astype(np.uint8)
    uv_planes = np.full((H // 2) * (W // 2) * 2, 128, dtype=np.uint8)
    wm_file = str(out_path) + ".wm.yuv"
    with open(wm_file, "wb") as f:
        f.write(y_plane.tobytes())
        f.write(uv_planes.tobytes())

    # blend "grainmerge" computes  A + B - 128  for every pixel (A = video frame, B = watermark frame).
    # Brightness: A + (W + 128) - 128 = A + W   -> the watermark is added.
    # Color:      A + 128 - 128       = A       -> unchanged.
    filt = ("[0:v]format=yuv420p[v];"
            "[v][1:v]blend=all_mode=grainmerge:shortest=1[out]")
    cmd = [FFMPEG, "-y", "-loglevel", "error",
           "-i", str(in_path),
           "-stream_loop", "-1", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", f"{W}x{H}", "-i", wm_file,
           "-filter_complex", filt,
           "-map", "[out]", "-map", "0:a?",
           "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-c:a", "copy",
           str(out_path)]
    subprocess.run(cmd, check=True)
    os.remove(wm_file)                                       # the helper file isn't needed anymore