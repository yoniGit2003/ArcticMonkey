# -----
# For IT: whose fingerprint is this?
#
#   python core\roster_lookup.py roster.csv 287728706
#   python core\roster_lookup.py roster.csv 0x11266442 --username-column login --email-column mail
#
# roster.csv: a header row and one person per line with a username column and an e-mail column
# (column names are auto-detected: username/user/userkey/login + email/mail; or pass them).
# Usernames are normalised exactly like the extension does (lowercase, "DOMAIN\" and "@..." stripped).
#
# 30 bits is small: a roster of 30 000 names has roughly a 35% chance of containing at least one
# pair with the same fingerprint, so collisions are always reported and a hit means "these
# people match", never "this is the person".
# -----
import argparse
import csv
import sys
from collections import defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from payload import FP_BITS, fingerprint, format_fingerprint, normalize_username  # noqa: E402

USER_HINTS = ("username", "user_name", "userkey", "user", "login", "id")
MAIL_HINTS = ("email", "e-mail", "mail")


def pick_column(header, hints, given, what):
    if given is not None:
        if given.lower() not in header:
            sys.exit(f"{what} column {given!r} not in header {header}")
        return header.index(given.lower())
    for h in hints:
        if h in header:
            return header.index(h)
    sys.exit(f"could not find the {what} column in header {header}; pass --{what}-column")


def read_roster(path, user_col=None, mail_col=None):
    with open(path, newline="", encoding="utf-8-sig") as f:
        rows = [r for r in csv.reader(f) if r and any(c.strip() for c in r)]
    if len(rows) < 2:
        sys.exit("roster needs a header row and at least one person")
    header = [c.strip().lower() for c in rows[0]]
    ui = pick_column(header, USER_HINTS, user_col, "username")
    mi = pick_column(header, MAIL_HINTS, mail_col, "email")
    people = []
    for r in rows[1:]:
        if len(r) > max(ui, mi) and r[ui].strip():
            people.append((r[ui].strip(), r[mi].strip()))
    return people


def parse_fp(text):
    text = text.strip().lower()
    value = int(text, 16) if text.startswith("0x") else int(text)
    if not 0 <= value < 2 ** FP_BITS:
        sys.exit(f"{text} is not a {FP_BITS}-bit fingerprint")
    return value


def main():
    ap = argparse.ArgumentParser(description="Match a recovered fingerprint against a roster.")
    ap.add_argument("roster", help="CSV with a username and an e-mail column")
    ap.add_argument("fingerprint", help="the value reported by detect.py (decimal or 0x...)")
    ap.add_argument("--username-column")
    ap.add_argument("--email-column")
    args = ap.parse_args()

    people = read_roster(args.roster, args.username_column, args.email_column)
    target = parse_fp(args.fingerprint)

    by_fp = defaultdict(dict)                                  # fp -> {normalised username: e-mail}
    for user, mail in people:
        name = normalize_username(user)
        if name:
            by_fp[fingerprint(name)].setdefault(name, mail)

    collisions = {fp: v for fp, v in by_fp.items() if len(v) > 1}
    print(f"{len(people)} roster rows, {len(by_fp)} distinct fingerprints")
    if collisions:
        print(f"WARNING: {len(collisions)} fingerprint(s) shared by more than one username:")
        for fp, v in sorted(collisions.items()):
            print(f"   {format_fingerprint(fp)}: " + ", ".join(f"{u} <{m}>" for u, m in v.items()))
        print()

    matches = by_fp.get(target, {})
    if not matches:
        print(f"No username in the roster has fingerprint {format_fingerprint(target)}.")
        sys.exit(1)
    if len(matches) == 1:
        (user, mail), = matches.items()
        print(f"Match: {user} <{mail}>   <-  {format_fingerprint(target)}")
    else:
        print(f"AMBIGUOUS: {len(matches)} people share fingerprint {format_fingerprint(target)}:")
        for u, m in matches.items():
            print(f"   {u} <{m}>")
        print("Do not act on the fingerprint alone; use other evidence to tell them apart.")


if __name__ == "__main__":
    main()
