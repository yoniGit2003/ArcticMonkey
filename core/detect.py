# -----
# The detector tool for IT. Point it at a suspicious file and it says whose copy it is.
#
#   python core\detect.py leaked.mp4
#   python core\detect.py leaked.mp3                      (audio only is fine)
#   python core\detect.py leaked.mp4 --check-video        (also scan the picture when the audio mark was found)
#   python core\detect.py leaked.mp4 --size 1920x1080     (video mark: if the original lecture wasn't 1280x720)
#   python core\detect.py leaked.mp4 --full               (video mark: scan everything, don't stop early)
#
# Two marks are looked for:
#   audio  (the main one): hidden in the sound, read from the whole file at once. The copy may
#          have been re-encoded, resampled, turned to mono, made louder or quieter, or cut at the
#          start or the end: every position inside the repeating 23.8 s pattern is tried.
#   video  (only in downloads made with the video mark switched on): hidden in the picture,
#          read a few seconds at a time, which is slow. It is scanned only when the audio mark
#          was not found, or when --check-video asks for it.
#
# It reports the 30-bit fingerprint of the downloader's username; map it to a person with
#   python core\roster_lookup.py roster.csv <fingerprint>
# It never guesses: a fingerprint is reported only if it passed the CRC-32 check, and if two
# different fingerprints turn up it says so instead of choosing.
# -----
import argparse
import subprocess
from collections import Counter

from payload import format_fingerprint

DEFAULT_KEY = 1234


def fmt_time(seconds):
    """75 -> '1:15', 3725 -> '1:02:05'"""
    seconds = int(seconds)
    h, m, s = seconds // 3600, (seconds % 3600) // 60, seconds % 60
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m}:{s:02d}"


def check_audio(path, key):
    """Returns the set of fingerprints found in the audio (empty = none)."""
    from audio_tools import read_file
    print("Audio mark: checking...")
    try:
        verdict, best = read_file(path, key)
    except subprocess.CalledProcessError:
        print("   no audio track that can be decoded.")
        return set()
    if best is None:
        print("   the audio is too short to check.")
        return set()
    print(f"   strongest reading: strength {best['strength']:.1f} (about 1 = nothing there), "
          f"file starts {best['offset_s']:.2f} s into the 23.8 s pattern")
    if verdict is None:
        print("   no audio watermark found.")
        return set()
    if verdict == "conflict":
        print("   WARNING: different fingerprints passed the check in the audio.")
        return {"conflict"}
    print(f"   found: fingerprint {format_fingerprint(verdict)}")
    return {verdict}


def check_video(path, key, size, full):
    """Returns the set of fingerprints found in the picture (empty = none)."""
    from detector import scan_video, video_size
    try:
        width, height = (int(x) for x in size.lower().split("x")) if size else video_size(path)
    except FileNotFoundError:
        print("Video mark: no video track.")
        return set()
    if not width or not height:
        print("Video mark: no video track.")
        return set()
    print(f"Video mark: checking (original size {width}x{height}; this reads the whole video and takes a while)...")
    found = scan_video(path, key, size=(width, height), stop_after=None if full else 3,
                       progress=lambda t: print(f"   scanned {fmt_time(t)}"))
    fps = Counter(fp for fp, _ in found)
    if not fps:
        print("   no video watermark found (normal for downloads made with the audio mark only).")
    for fp, count in fps.items():
        times = ", ".join(fmt_time(t) for f, t in found if f == fp)[:80]
        print(f"   found: fingerprint {format_fingerprint(fp)} in {count} window(s), starting at: {times}")
    return set(fps)


def main():
    parser = argparse.ArgumentParser(description="Find the fingerprint hidden in a lecture recording.")
    parser.add_argument("file", help="path of the video or audio file to check")
    parser.add_argument("--key", type=int, default=DEFAULT_KEY, help="the secret key")
    parser.add_argument("--no-audio", action="store_true", help="skip the audio mark")
    parser.add_argument("--no-video", action="store_true", help="never scan the video mark")
    parser.add_argument("--check-video", action="store_true",
                        help="scan the video mark even when the audio mark was found (default: only when it was not)")
    parser.add_argument("--size", default=None,
                        help="video mark: the ORIGINAL lecture size, e.g. 1280x720. Default: the file's own size "
                             "(pass it only if the leaked copy was resized)")
    parser.add_argument("--full", action="store_true",
                        help="video mark: scan the whole video instead of stopping after 3 hits")
    args = parser.parse_args()

    print(f"Checking {args.file}")
    audio = set() if args.no_audio else check_audio(args.file, args.key)
    audio_found = bool(audio - {"conflict"}) and "conflict" not in audio
    video = set()
    if args.no_video:
        pass
    elif audio_found and not args.check_video:
        print("Video mark: not scanned, the audio mark was found (--check-video scans it too).")
    else:
        video = check_video(args.file, args.key, args.size, args.full)

    found = audio | video
    print()
    if not found:
        print("No watermark found.")
        print("(Either the file wasn't downloaded through Arctic Monkey, or it was damaged too much.)")
    elif len(found) == 1 and "conflict" not in found:
        fp = next(iter(found))
        where = " and ".join(w for w, s in (("audio", audio), ("video", video)) if s)
        print(f"Watermark found ({where}): fingerprint {format_fingerprint(fp)}")
        print(f"\nTo identify the person:  python core\\roster_lookup.py roster.csv {fp}")
    else:
        print("WARNING: different fingerprints were found. Do not act on this result; investigate manually.")
        for fp in sorted(f for f in found if f != "conflict"):
            print(f"   {format_fingerprint(fp)}  ({'audio' if fp in audio else ''}{' video' if fp in video else ''})")


if __name__ == "__main__":
    main()
