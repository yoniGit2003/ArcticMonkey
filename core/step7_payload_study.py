# -----
# Step 7: which payload suits the AUDIO mark?  (fingerprint size x error correction x strength)
#
#   python core\step7_payload_study.py test_media\lecture.panobf1 --depths 1 0.5 0.25
#   python core\step7_payload_study.py --report                       (print the tables again)
#   python core\step7_payload_study.py test_media\lecture.panobf1 --validate   (check the method)
#
# For every strength the lecture is watermarked once (the file step6a made: output\audio6a\
# delivered_<x>dB.m4a) and put through the full attack table. Every payload option is then read
# from THE SAME attacked audio. That is possible without embedding again because the embedder
# does one thing per slot of the pattern, "louder" or "quieter", and never looks at which payload
# bit a slot belongs to: giving the slots to 64 bits instead of 112 changes only the detector's
# bookkeeping. (--validate embeds a 64-bit payload for real and compares.)
#
# Per attack: the whole file, and windows of 0.5 .. 10 minutes taken at 20 places spread over
# the lecture ("somebody leaks only a part"). Each reading does the full search over the 2048
# positions inside the pattern and counts only if the CRC-32 passes with the right fingerprint.
# -----
import argparse
import hashlib
import json
import os
import subprocess
import tempfile
import time
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np
from scipy import sparse

import prng
from audio_tools import decode_mono
from audio_watermark import FS, HOP, K, N_BANDS, PERIOD, SLOTS, _folded, frame_band_energies, slot_tables
from payload import crc, hamming_decode, hamming_encode, int_to_bits, bits_to_int, make_payload
from step6a_audio import ATTACKS
from video_tools import FFMPEG

KEY, IDENTITY = 1234, "jdoe"
OUT = Path(__file__).parent.parent / "output" / "payload7"
LENGTHS = [0.25, 0.5, 1, 2, 3, 5, 10]          # minutes
WINDOWS = 20                             # places per length
PER_MINUTE = 60 * FS / HOP               # frames


# ---------- codes ----------
_B = ["110111000101", "101110001011", "011100010111", "111000101101", "110001011011", "100010110111",
      "000101101111", "001011011101", "010110111001", "101101110001", "011011100011", "111111111110"]
_G = np.hstack([np.eye(12, dtype=np.int64), np.array([[int(c) for c in row] for row in _B])])
_MSG12 = (np.arange(4096)[:, None] >> np.arange(11, -1, -1)) & 1
GOLAY = (_MSG12 @ _G) % 2                                   # the 4096 words of the extended Golay code (24,12), distance 8
assert (GOLAY[1:].sum(axis=1)).min() == 8
_MSG4 = (np.arange(16)[:, None] >> np.arange(3, -1, -1)) & 1
HAMMING = np.array([hamming_encode(list(m)) for m in _MSG4])  # the 16 words of Hamming(7,4)


def fp_of(identity, bits):
    return int.from_bytes(hashlib.sha256(identity.encode()).digest()[:8], "big") >> (64 - bits)


class Scheme:
    """fingerprint (F bits) + CRC-32, then one of: none | ham-hard | ham-soft | golay | rep3"""
    def __init__(self, F, ecc):
        self.F, self.ecc, self.name = F, ecc, f"{F}+{ecc}"
        data = F + 32
        self.data = data + {"none": 0, "rep3": 0, "ham-hard": -data % 4, "ham-soft": -data % 4, "golay": -data % 12}[ecc]
        self.n = {"none": self.data, "rep3": 3 * self.data, "ham-hard": self.data * 7 // 4, "ham-soft": self.data * 7 // 4, "golay": 2 * self.data}[ecc]
        self.truth = fp_of(IDENTITY, F)
        self.codeword = self.encode(self.truth)
        assert len(self.codeword) == self.n and self.decode(np.where(self.codeword == 1, 5.0, -5.0)) == self.truth

    def encode(self, fp):
        d = int_to_bits(fp, self.F)
        d = d + crc(d)
        d = np.array(d + [0] * (self.data - len(d)))
        if self.ecc == "none":
            return d
        if self.ecc == "rep3":
            return np.repeat(d, 3)
        if self.ecc.startswith("ham"):
            return HAMMING[d.reshape(-1, 4) @ [8, 4, 2, 1]].ravel()
        return GOLAY[d.reshape(-1, 12) @ (1 << np.arange(11, -1, -1))].ravel()

    def decode(self, z):
        """soft scores (positive = 1) -> fingerprint, or None when the CRC-32 does not fit"""
        if self.ecc == "none":
            d = (z > 0).astype(int)
        elif self.ecc == "rep3":
            d = (z.reshape(-1, 3).sum(axis=1) > 0).astype(int)
        elif self.ecc == "ham-hard":
            d = np.array([b for g in (z > 0).astype(int).reshape(-1, 7) for b in hamming_decode(list(g))[0]])
        elif self.ecc == "ham-soft":                           # the closest of the 16 words to the scores
            best = (z.reshape(-1, 7) @ (2 * HAMMING.T - 1)).argmax(axis=1)
            d = _MSG4[best].ravel()
        else:                                                  # the closest of the 4096 words
            best = (z.reshape(-1, 24) @ (2 * GOLAY.T - 1)).argmax(axis=1)
            d = _MSG12[best].ravel()
        d = [int(b) for b in d]
        return bits_to_int(d[:self.F]) if crc(d[:self.F]) == d[self.F:self.F + 32] else None


SCHEMES = [Scheme(F, ecc) for ecc in ("none", "ham-hard", "ham-soft", "golay") for F in (32, 40, 48)] + [Scheme(32, "rep3")]
ROLL = (np.arange(PERIOD)[None, :] - np.arange(PERIOD)[:, None]) % PERIOD      # ROLL[q] = np.roll(rows, q)


class Tables:
    """Detector bookkeeping for every payload length, for a file that was marked with `marked_bits`
    (default: the 112-bit payload step6a embedded)."""
    def __init__(self, key, embed_key=KEY, marked_bits=None):
        marked_bits = np.array(make_payload(IDENTITY) if marked_bits is None else marked_bits)
        pattern = np.array(prng.pattern(int(embed_key), SLOTS))
        owners = np.array(prng.shuffled_owners(int(embed_key), SLOTS, len(marked_bits)))
        base = pattern * np.where(marked_bits[owners] == 1, 1.0, -1.0)        # what the embedder did to every slot
        if key != embed_key:                                                    # control: somebody else's key
            base = np.array(prng.pattern(int(key), SLOTS)).astype(float)
        self.base = base.reshape(PERIOD, N_BANDS).astype(np.float32)
        self.owner = {}
        for n in sorted({s.n for s in SCHEMES}):
            o = np.array(prng.shuffled_owners(int(key), SLOTS, n))
            self.owner[n] = sparse.csr_matrix((np.ones(SLOTS, dtype=np.float32), (o, np.arange(SLOTS))), shape=(n, SLOTS))


def read_all(BE, tables, top=8):
    """Every scheme read from the same audio. -> {scheme name: {"verdict", "strength", "weakest"}}"""
    folds = [_folded(BE, r) for r in range(K)]
    out = {}
    per_n = {}
    for r, (total, power) in enumerate(folds):
        X = (total.astype(np.float32)[ROLL] * tables.base).reshape(PERIOD, SLOTS).T      # (slots, q)
        P = power.astype(np.float32)[ROLL].reshape(PERIOD, SLOTS).T
        for n, M in tables.owner.items():
            z = ((M @ X) / np.sqrt(M @ P + 1e-12)).T                                      # (q, n): all bits "sent as 1"
            strength = np.abs(z).mean(axis=1)
            keep = np.argsort(-strength)[:top]
            per_n.setdefault(n, []).extend((float(strength[q]), z[q].astype(np.float64)) for q in keep)
    for s in SCHEMES:
        cands = sorted(per_n[s.n], key=lambda c: -c[0])[:top]
        sign = np.where(s.codeword == 1, 1.0, -1.0)
        passed = {fp for fp in (s.decode(z * sign) for _, z in cands) if fp is not None}
        verdict = "none" if not passed else "read" if passed == {s.truth} else "WRONG"
        out[s.name] = {"verdict": verdict, "strength": round(cands[0][0], 2), "weakest": round(float((cands[0][1]).min()), 2)}
    return out


def window_starts(n_frames, minutes):
    length = int(minutes * PER_MINUTE)
    return length, [int(x) for x in np.linspace(0, max(0, n_frames - length), WINDOWS)]


def run_attack(job):
    label, src, encoder, af, key, tmp = job
    t0 = time.time()
    path = src
    if encoder:
        path = os.path.join(tmp, f"{os.getpid()}_{abs(hash(label))}.bin")
        subprocess.run([FFMPEG, "-y", "-loglevel", "error", "-i", str(src), "-vn", *encoder, path], check=True)
    BE = frame_band_energies(decode_mono(path, af))
    if encoder:
        os.remove(path)
    tables = Tables(key)
    row = {"label": label, "minutes": len(BE) / PER_MINUTE, "full": read_all(BE, tables), "windows": {}}
    for minutes in LENGTHS:
        length, starts = window_starts(len(BE), minutes)
        row["windows"][str(minutes)] = [read_all(BE[a:a + length], tables) for a in starts]
    row["seconds"] = round(time.time() - t0)
    return row


def measure(source, depths, jobs):
    OUT.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="arcticmonkey_payload_") as tmp, ProcessPoolExecutor(jobs) as pool:
        for depth in depths:
            delivered = OUT.parent / "audio6a" / f"delivered_{depth:g}dB.m4a"
            if not delivered.exists():
                raise SystemExit(f"{delivered} is missing: run step6a_audio.py --depths {depth:g} first")
            todo = [(label, str(delivered), enc, af, KEY, tmp) for label, enc, af in ATTACKS]
            todo.append(("control: wrong key", str(delivered), None, None, KEY + 1, tmp))
            if depth == depths[0]:
                plain = os.path.join(tmp, "plain.m4a")
                subprocess.run([FFMPEG, "-y", "-loglevel", "error", "-i", source, "-vn", "-c:a", "aac", "-b:a", "128k", plain], check=True)
                todo.append(("control: no watermark", plain, None, None, KEY, tmp))
            rows = []
            for row in pool.map(run_attack, todo):
                rows.append(row)
                print(f"{depth:g} dB  {row['label']:32} {row['seconds']:5d} s   whole file: "
                      + " ".join(f"{k}={v['verdict']}" for k, v in row["full"].items() if v["verdict"] != "read"), flush=True)
                (OUT / f"results_{depth:g}dB.json").write_text(json.dumps(rows), encoding="utf-8")


# ---------- the report ----------
def report():
    names = [s.name for s in SCHEMES]
    for path in sorted(OUT.glob("results_*dB.json"), reverse=True):
        rows = json.loads(path.read_text(encoding="utf-8"))
        marked = [r for r in rows if not r["label"].startswith("control")]
        controls = [r for r in rows if r["label"].startswith("control")]
        print(f"\n===== {path.stem.split('_')[1]} =====   ({len(marked)} attacks, {WINDOWS} windows per length)")
        wrong = sum(v["verdict"] == "WRONG" for r in rows for res in [r["full"], *sum(r["windows"].values(), [])] for v in res.values())
        false = sum(v["verdict"] != "none" for r in controls for res in [r["full"], *sum(r["windows"].values(), [])] for v in res.values())
        total_c = sum(len(res) for r in controls for res in [r["full"], *sum(r["windows"].values(), [])])
        print(f"wrong fingerprints: {wrong};  controls (wrong key / no watermark) that read anything: {false} of {total_c} readings")
        print("\nwhole file: attacks read (of %d), weakest bit score over all attacks" % len(marked))
        for n in names:
            ok = sum(r["full"][n]["verdict"] == "read" for r in marked)
            print(f"  {n:12} bits {next(s.n for s in SCHEMES if s.name == n):3d}   {ok:2d}   strength {min(r['full'][n]['strength'] for r in marked):5.1f}   weakest {min(r['full'][n]['weakest'] for r in marked):5.1f}")
        print("\nwindows that read, % (all attacks pooled; of the windows where ANY option reads in brackets)")
        print("  " + " " * 12 + "".join(f"{m:>7g} min" for m in LENGTHS))
        for n in names:
            cells = []
            for m in LENGTHS:
                w = [res for r in marked for res in r["windows"][str(m)]]
                alive = [res for res in w if any(v["verdict"] == "read" for v in res.values())]
                cells.append(f"{100 * sum(res[n]['verdict'] == 'read' for res in w) / len(w):5.0f} ({100 * sum(res[n]['verdict'] == 'read' for res in alive) / max(1, len(alive)):3.0f})")
            print(f"  {n:12}" + " ".join(cells))
        print("\nper attack: windows that read, % at 1 / 2 / 5 min")
        print("  " + " " * 32 + " ".join(f"{n:>12}" for n in names))
        for r in marked:
            print(f"  {r['label']:32}" + " ".join(
                "/".join(f"{100 * sum(res[n]['verdict'] == 'read' for res in r['windows'][m]) // WINDOWS:3d}" for m in ("1", "2", "5")).rjust(12) for n in names))


# ---------- is "same audio, different bookkeeping" right?  embed a 64-bit payload for real ----------
def validate(source, start=1500, seconds=1200, depth=1.0):
    from audio_tools import AAC_128, AAC_SHIFT
    from audio_watermark import BLOCK, embed_block
    s64 = next(s for s in SCHEMES if s.name == "32+none")
    pattern, _ = slot_tables(KEY)
    owners64 = np.array(prng.shuffled_owners(KEY, SLOTS, s64.n)).reshape(PERIOD, N_BANDS)
    signs = {"112 bits (as shipped)": None, "64 bits (really embedded)": pattern * np.where(s64.codeword[owners64] == 1, 1.0, -1.0)}
    from audio_watermark import slot_signs
    signs["112 bits (as shipped)"] = slot_signs(make_payload(IDENTITY), KEY)
    with tempfile.TemporaryDirectory(prefix="arcticmonkey_payload_") as tmp:
        raw = subprocess.run([FFMPEG, "-loglevel", "error", "-ss", str(start), "-t", str(seconds), "-i", source, "-vn",
                              "-ac", "2", "-ar", str(FS), "-f", "s16le", "-"], check=True, stdout=subprocess.PIPE).stdout
        pcm = np.frombuffer(raw, dtype=np.int16).reshape(-1, 2)
        for label, sg in signs.items():
            parts, b = [np.zeros((AAC_SHIFT, 2), dtype=np.int16)], 0
            while b * BLOCK - HOP < len(pcm):
                parts.append(embed_block(pcm[max(0, b * BLOCK - HOP):(b + 1) * BLOCK], b, sg, depth))
                b += 1
            out = os.path.join(tmp, "v.m4a")
            subprocess.run([FFMPEG, "-y", "-loglevel", "error", "-f", "s16le", "-ar", str(FS), "-ac", "2", "-i", "-", *AAC_128, out],
                           input=np.concatenate(parts).tobytes(), check=True)
            for attack, enc in (("as delivered", None), ("MP3 64k", ["-c:a", "libmp3lame", "-b:a", "64k", "-f", "mp3"])):
                path = out
                if enc:
                    path = os.path.join(tmp, "a.bin")
                    subprocess.run([FFMPEG, "-y", "-loglevel", "error", "-i", out, *enc, path], check=True)
                BE = frame_band_energies(decode_mono(path))
                if sg is signs["112 bits (as shipped)"]:
                    res = read_all(BE, Tables(KEY))["32+none"]
                    print(f"{attack:13} predicted for 64 bits from the 112-bit file: strength {res['strength']:.2f}, weakest {res['weakest']:.2f}, {res['verdict']}")
                else:
                    res = read_all(BE, Tables(KEY, marked_bits=s64.codeword))["32+none"]
                    print(f"{attack:13} measured with 64 bits really embedded:     strength {res['strength']:.2f}, weakest {res['weakest']:.2f}, {res['verdict']}")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("source", nargs="?")
    ap.add_argument("--depths", type=float, nargs="+", default=[1.0])
    ap.add_argument("--jobs", type=int, default=3)
    ap.add_argument("--report", action="store_true")
    ap.add_argument("--validate", action="store_true")
    args = ap.parse_args()
    if args.validate:
        validate(args.source)
    elif args.report:
        report()
    else:
        measure(args.source, args.depths, args.jobs)
        report()
