# -----
# Show how an identity is normalised and fingerprinted (the logic lives in payload.py).
#
#   python core\identity.py "unified\tsitseluk1" tsitseluk1@mail.tau.ac.il
# -----
import sys

from payload import PAYLOAD_BITS, fingerprint, format_fingerprint, normalize_username

if __name__ == "__main__":
    print(f"payload = {PAYLOAD_BITS} bits")
    for arg in sys.argv[1:]:
        try:
            print(f"{arg!r:40} -> username={normalize_username(arg)!r:16} fingerprint={format_fingerprint(fingerprint(arg))}")
        except ValueError as e:
            print(f"{arg!r:40} -> ERROR: {e}")
