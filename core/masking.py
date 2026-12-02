# -----
# Perceptual masking: decide how strong the watermark may be in every 8x8 tile.
#
# Two kinds of lecture video need two different rules (measured on real Panopto content):
#
# CAMERA mode (a camera filming the room):
#   busy tile (std of its pixels >= REF, in ALL sampled frames, and all 8 neighbours busy too)
#   -> full strength; flat tiles (the empty board) -> FLOOR. Grain hides in texture.
#
# COMPOSITE mode (screen share + a small camera inset, Panopto's "podcast" layout):
#   slides are computer graphics: sharp text on flat white has a high std but grain on it is
#   obvious, and it carries little (crf-35 re-encodes wipe it). The camera inset, however,
#   changes all the time (live video) and hides a static grain. So: tiles whose TEMPORAL std
#   over the chunk is >= T_HI get full strength, <= T_LO nothing (dead zone keeps camera noise
#   of ~2 gray levels out), and the spatial rule is not used at all.
#
# Mode: a composite has a large share of perfectly static tiles (temporal std ~ 0: the slide
# while it is not scrolling); a camera never does (sensor/codec noise everywhere).
# -----
import cv2
import numpy as np

REF = 4.0             # camera mode: tile std at which a tile is fully busy
T_LO, T_HI = 4.0, 8.0 # composite mode: temporal std dead zone / full strength
STATIC_STD = 0.3      # a tile is "perfectly static" below this temporal std
STATIC_SHARE = 0.4    # composite mode when at least this share of tiles is perfectly static


def _tiles(gray):
    H, W = gray.shape
    H8, W8 = H // 8 * 8, W // 8 * 8
    return gray[:H8, :W8].reshape(H8 // 8, 8, W8 // 8, 8)


def tile_activity(gray):
    """Standard deviation of every 8x8 tile -> a (H/8) x (W/8) map."""
    return _tiles(gray).std(axis=(1, 3))


def temporal_activity(frames):
    """Per tile: mean over its pixels of the standard deviation across the frames."""
    return _tiles(np.stack(frames).std(axis=0)).mean(axis=(1, 3))


def content_mode(frames):
    """'composite' (screen share + inset) or 'camera'."""
    if len(frames) < 2:
        return "camera"
    static = (temporal_activity(frames) < STATIC_STD).mean()
    return "composite" if static >= STATIC_SHARE else "camera"


def strength_map(frames, floor=0.25, ref=REF, mode="auto", mark_composite=False):
    """frames: grayscale frames sampled from the same chunk (about one per second).
    Returns a number between `floor` and 1 for every tile (multiply by ALPHA_MAX to get the strength).
    Composite chunks get all zeros (decision 2026-12-02: even alpha 10 showed in the inset, see
    extension/README.md "Known limitation"); mark_composite=True re-enables the temporal rule for experiments."""
    if mode == "auto":
        mode = content_mode(frames)
    if mode == "composite":
        if not mark_composite:
            return np.zeros(tile_activity(frames[0]).shape)
        s = np.clip((temporal_activity(frames) - T_LO) / (T_HI - T_LO), 0.0, 1.0)
    else:
        activity = np.min([tile_activity(f) for f in frames], axis=0)         # busy in ALL frames
        s = activity / ref
    s = cv2.erode(s.astype(np.float32), np.ones((3, 3)))                     # and all neighbours busy
    return np.clip(s, floor, 1.0)


def sample_frames(path, every=25):
    """Read every `every`-th frame of a video file as grayscale (Y). Cheap: skipped frames aren't converted.
    Default: one frame per second at 25 fps (temporal statistics need a handful of frames per chunk)."""
    cap = cv2.VideoCapture(str(path))
    frames = []
    while True:
        ok, frame = cap.read()
        if not ok:
            break
        frames.append(cv2.cvtColor(frame, cv2.COLOR_BGR2YCrCb)[:, :, 0].astype(np.float64))
        for _ in range(every - 1):
            cap.grab()
    cap.release()
    return frames
