# -----
# The detector tool for IT. Point it at a suspicious video and it says whose copy it is.
#
#   python core\detect.py leaked.mp4
#   python core\detect.py leaked.mp4 --size 1920x1080     (if the original lecture wasn't 1280x720)
#   python core\detect.py leaked.mp4 --full               (scan the whole video, don't stop early)
#
# It reports the 30-bit fingerprint of the downloader's username; map it to a person with
#   python core\roster_lookup.py roster.csv <fingerprint>
# It never guesses: a fingerprint is reported only if it passed the CRC-32 check.
# -----
import argparse
from collections import Counter

from detector import scan_video, video_size
from payload import format_fingerprint

DEFAULT_KEY = 1234


def fmt_time(seconds):
    """75 -> '1:15', 3725 -> '1:02:05'"""
    seconds = int(seconds)
    h, m, s = seconds // 3600, (seconds % 3600) // 60, seconds % 60
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m}:{s:02d}"


def main():
    parser = argparse.ArgumentParser(description="Find the fingerprint hidden in a lecture video.")
    parser.add_argument("video", help="path of the video to check")
    parser.add_argument("--size", default=None,
                        help="the ORIGINAL lecture size, e.g. 1280x720. Default: the video's own size "
                             "(pass it only if the leaked copy was resized)")
    parser.add_argument("--key", type=int, default=DEFAULT_KEY, help="the secret key")
    parser.add_argument("--full", action="store_true",
                        help="scan the whole video instead of stopping after 3 hits")
    args = parser.parse_args()

    if args.size:
        width, height = (int(x) for x in args.size.lower().split("x"))
    else:
        width, height = video_size(args.video)
    print(f"Checking {args.video} (original size {width}x{height})...")

    found = scan_video(args.video, args.key, size=(width, height),
                       stop_after=None if args.full else 3,
                       progress=lambda t: print(f"   scanned {fmt_time(t)}"))

    fps = Counter(fp for fp, _ in found)
    print()
    if not fps:
        print("No watermark found.")
        print("(Either the video wasn't downloaded through Arctic Monkey, or it was damaged too much,")
        print(" or it was cropped, or --size doesn't match the original lecture.)")
    elif len(fps) == 1:
        fp = next(iter(fps))
        times = ", ".join(fmt_time(t) for _, t in found[:10])
        print(f"Watermark found: fingerprint {format_fingerprint(fp)}")
        print(f"Seen in {len(found)} window(s), starting at: {times}")
        print(f"\nTo identify the person:  python core\\roster_lookup.py roster.csv {fp}")
    else:
        print("WARNING: different fingerprints were found. Do not act on this result; investigate manually.")
        for fp, count in fps.items():
            print(f"   {format_fingerprint(fp)}: {count} window(s)")


if __name__ == "__main__":
    main()
