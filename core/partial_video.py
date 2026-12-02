# -----
# Partial watermarking: only re-encode some pieces of the lecture, copy the rest untouched.
#
# 1. Cut the video into ~10 s chunks WITHOUT re-encoding (cuts happen at keyframes).
# 2. Watermark every Nth chunk (the only part that gets re-encoded), copy the others as they are.
# 3. Glue the chunks back together (again without re-encoding) and put the original audio back.
#
# Re-encoding is the slow part, so watermarking 1 chunk out of every 6 is about 6x faster.
# -----
import shutil
import subprocess
import tempfile
from pathlib import Path

import numpy as np

from fast_video import make_watermark_image
from masking import strength_map, sample_frames
from video_tools import FFMPEG


def run(cmd):
    subprocess.run([FFMPEG, "-y", "-loglevel", "error", *cmd], check=True)


def split_into_chunks(in_path, folder, chunk_seconds):
    """Cut the video (no audio) into chunks of about chunk_seconds, without re-encoding."""
    run(["-i", str(in_path), "-map", "0:v", "-c", "copy", "-bsf:v", "h264_mp4toannexb",
         "-f", "segment", "-segment_time", str(chunk_seconds), "-reset_timestamps", "1",
         str(folder / "chunk_%05d.ts")])
    return sorted(folder.glob("chunk_*.ts"))


def write_watermark_file(wm, path, W, H):
    """Save the watermark image as one raw yuv420p frame: Y = W + 128, color planes = 128."""
    with open(path, "wb") as f:
        f.write(np.clip(np.round(wm) + 128, 0, 255).astype(np.uint8).tobytes())
        f.write(np.full((H // 2) * (W // 2) * 2, 128, dtype=np.uint8).tobytes())


def watermark_chunk(chunk, out, wm_file, W, H, preset="veryfast", crf=18):
    """Re-encode ONE chunk with the watermark added (same blend trick as fast_video.py)."""
    filt = ("[0:v]format=yuv420p[v];"
            "[v][1:v]blend=all_mode=grainmerge:shortest=1[out]")
    run(["-i", str(chunk),
         "-stream_loop", "-1", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", f"{W}x{H}", "-i", str(wm_file),
         "-filter_complex", filt, "-map", "[out]",
         "-c:v", "libx264", "-preset", preset, "-crf", str(crf), "-profile:v", "main",
         str(out)])


def watermark_video_partial(in_path, out_path, student_id, key, alpha, W, H,
                            chunk_seconds=10, every_nth=6, masked=True, floor=0.25, preset="veryfast", crf=18):
    """Watermark 1 chunk out of every `every_nth`. Returns (chunks watermarked, total chunks).
    masked=True: alpha is the MAXIMUM strength, used in busy tiles; flat tiles get floor * alpha."""
    folder = Path(tempfile.mkdtemp(prefix="arcticmonkey_"))
    try:
        if not masked:
            # the same watermark for every chunk: compute it once
            wm_file = folder / "wm.yuv"
            write_watermark_file(make_watermark_image(W, H, student_id, key, alpha), wm_file, W, H)

        chunks = split_into_chunks(in_path, folder, chunk_seconds)

        final_list = []
        marked = 0
        for i, chunk in enumerate(chunks):
            if i % every_nth == 0:                       # chunk 0, 6, 12, ... get the watermark
                if masked:
                    # each chunk shows different content, so it gets its own strength map
                    strength = strength_map(sample_frames(chunk), floor=floor)
                    wm_file = folder / "wm.yuv"
                    write_watermark_file(make_watermark_image(W, H, student_id, key, alpha, strength),
                                         wm_file, W, H)
                out = folder / f"wm_{chunk.name}"
                watermark_chunk(chunk, out, wm_file, W, H, preset=preset, crf=crf)
                final_list.append(out)
                marked += 1
            else:                                        # the rest are used exactly as they were
                final_list.append(chunk)

        # a text file listing the chunks in order, for ffmpeg's "concat" (glue) step
        list_file = folder / "list.txt"
        list_file.write_text("".join(f"file '{p.as_posix()}'\n" for p in final_list))

        # glue the video chunks together and take the audio from the original, all without re-encoding
        run(["-f", "concat", "-safe", "0", "-i", str(list_file), "-i", str(in_path),
             "-map", "0:v", "-map", "1:a?", "-c", "copy", "-movflags", "+faststart",
             str(out_path)])
        return marked, len(chunks)
    finally:
        shutil.rmtree(folder, ignore_errors=True)        # delete the temporary chunks