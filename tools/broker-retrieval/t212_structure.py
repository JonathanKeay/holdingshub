#!/usr/bin/env python3
"""Compare a Trading 212 History CSV against what the T212 Importer BUILD v4 Power Query requires.

Prints STRUCTURE ONLY: columns (known / unknown / missing), time column, row counts per Action,
time range, ID coverage. Never prints amounts, tickers, names or IDs.

Usage:
  python3 -I t212_structure.py <api.csv> [<manual-export.csv>]
With a second file: compares the two row-by-row, matched by T212 "ID" (rows without an ID by
full content), and reports matching / differing / only-in-one counts per Action.
"""
import csv, hashlib, io, os, sys
from collections import Counter
from datetime import datetime

# Copied from importers/powerquery/t212/T212_Source_Rows.m and T212_Engine.m (BUILD v4)
TIME_COLUMNS = ["Time (UTC)", "Time"]
DATA_COLUMNS = ["Action", "ISIN", "Ticker", "Name", "Notes", "ID",
                "No. of shares", "Price / share", "Currency (Price / share)", "Exchange rate",
                "Result", "Currency (Result)", "Total", "Currency (Total)",
                "Withholding tax", "Currency (Withholding tax)",
                "Currency conversion fee", "Currency (Currency conversion fee)",
                "Transaction fee", "Currency (Transaction fee)",
                "Finra fee", "Currency (Finra fee)",
                "Stamp duty reserve tax", "Currency (Stamp duty reserve tax)",
                "Stamp duty", "Currency (Stamp duty)",
                "French transaction tax", "Currency (French transaction tax)"]
REQUIRED = ["Action", "Total"]
KNOWN_ACTIONS = {"Market buy", "Limit buy", "Stop buy", "Stop limit buy",
                 "Market sell", "Limit sell", "Stop sell", "Stop limit sell",
                 "Stock split open", "Stock split close",
                 "Dividend (Ordinary)", "Dividend (Dividend)", "Dividend (Bonus)",
                 "Deposit", "Withdrawal", "Interest on cash", "Result adjustment"}


def v4_time_ok(t0):
    """Mirror of T212_Engine.m ParseUtc acceptance rules."""
    t0 = (t0 or "").strip()
    t1 = t0[:-6] if t0.endswith("+00:00") else (t0[:-1] if t0.endswith("Z") else t0)
    if "+" in t1 or (len(t1) > 19 and "-" in t1[19:]):
        return False
    t2 = t1.split(".")[0].replace("T", " ")
    try:
        datetime.strptime(t2, "%Y-%m-%d %H:%M:%S"); return True
    except ValueError:
        return False


def load(path):
    raw = open(path, "rb").read()
    info = {"bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest(),
            "bom": raw.startswith(b"\xef\xbb\xbf"), "crlf": b"\r\n" in raw}
    try:
        text = raw.decode("utf-8-sig"); info["utf8"] = True
    except UnicodeDecodeError:
        text = raw.decode("latin-1"); info["utf8"] = False
    rows = list(csv.reader(io.StringIO(text)))
    return info, (rows[0] if rows else []), rows[1:]


def analyse(path):
    info, hdr, data = load(path)
    out = [f"File: {os.path.basename(path)}",
           f"  bytes={info['bytes']} sha256={info['sha256'][:16]}... utf8={info['utf8']} BOM={info['bom']} CRLF={info['crlf']} data rows={len(data)}"]
    if not hdr or not data:
        # T212_Source_Rows.m: an empty or header-only file becomes one "no activity" row - accepted.
        out.append("  Empty / header-only export (no activity in period).")
        out.append("  Verdict: ACCEPTED by v4 as a no-activity file")
        return out, info, hdr, [], None
    problems = []
    dup = [h for h, n in Counter(hdr).items() if n > 1]
    if dup:
        problems.append(f"repeated column names {dup} (query would stop)")
    tcol = next((c for c in TIME_COLUMNS if c in hdr), None)
    missing_req = [c for c in REQUIRED if c not in hdr]
    if tcol is None or missing_req:
        problems.append(f"no time column or missing required {missing_req} (query would stop)")
    unknown = [c for c in hdr if c not in TIME_COLUMNS + DATA_COLUMNS]
    absent = [c for c in DATA_COLUMNS if c not in hdr]
    out.append(f"  Columns: {len(hdr)} | time column: {tcol!r}")
    out.append(f"  Column order: {hdr}")
    out.append(f"  Extra columns NOT known to v4 (reported on Checks, ignored): {unknown or 'none'}")
    out.append(f"  v4 columns absent (filled as blank; normal if no such rows): {absent or 'none'}")
    recs = [dict(zip(hdr, r)) for r in data]
    bad = sum(1 for r in data if len(r) != len(hdr))
    if bad:
        problems.append(f"{bad} rows with wrong number of fields")
    acts = Counter(r.get("Action", "") for r in recs)
    out.append(f"  Actions: {dict(sorted(acts.items()))}")
    unk = sorted(a for a in acts if a not in KNOWN_ACTIONS)
    if unk:
        out.append(f"  !! Actions not handled by v4 (would go to Review / Checks): {unk}")
    if tcol:
        ts = sorted(r[tcol] for r in recs if r.get(tcol))
        if ts:
            out.append(f"  Time range: {ts[0]} .. {ts[-1]}  (sample format: {ts[0]!r})")
        badt = sum(1 for r in recs if not v4_time_ok(r.get(tcol, "")))
        out.append(f"  Timestamps v4 would reject: {badt}")
        if badt:
            problems.append(f"{badt} timestamps not accepted by v4 ParseUtc (query would stop)")
    if "ID" in hdr:
        ids = [r["ID"] for r in recs if r.get("ID")]
        out.append(f"  Rows with ID: {len(ids)}/{len(recs)}; duplicate IDs: {len(ids) - len(set(ids))}")
        noid = Counter(r.get("Action", "") for r in recs if not r.get("ID"))
        if noid:
            out.append(f"  Rows without ID, by Action (v4 uses a content key for these): {dict(noid)}")
    for p in problems:
        out.append("  !! " + p)
    out.append("  Verdict: " + ("STRUCTURE COMPATIBLE with v4" if not problems else "NEEDS ATTENTION (see !! lines)"))
    return out, info, hdr, recs, tcol


def key(r, tcol):
    return ("ID", r["ID"]) if r.get("ID") else ("ROW", tuple(sorted((k, v) for k, v in r.items() if k != tcol)) + ((tcol, r.get(tcol)),))


def main():
    if len(sys.argv) not in (2, 3):
        sys.exit(__doc__)
    a, ia, ha, ra, ta = analyse(sys.argv[1]); print("\n".join(a))
    if len(sys.argv) == 2:
        return
    b, ib, hb, rb, tb = analyse(sys.argv[2]); print("\n".join(b))
    print("Comparison (API vs manual):")
    if ia["sha256"] == ib["sha256"]:
        print("  Files are byte-for-byte IDENTICAL."); return
    print(f"  Same columns in same order: {ha == hb}" + ("" if ha == hb else f" | only API: {[c for c in ha if c not in hb]} | only manual: {[c for c in hb if c not in ha]}"))
    common = [c for c in ha if c in hb]
    norm = lambda r, t: {("TIME" if c == t else c): r.get(c, "") for c in common + ([t] if t else []) if c in r}
    ma = {key(r, ta): norm(r, ta) for r in ra}
    mb = {key(r, tb): norm(r, tb) for r in rb}
    both = ma.keys() & mb.keys()
    same = [k for k in both if ma[k] == mb[k]]
    diff = [k for k in both if ma[k] != mb[k]]
    fields = Counter(c for k in diff for c in ma[k] if ma[k].get(c) != mb[k].get(c))
    only_a = Counter(ma[k].get("Action", "") for k in ma.keys() - mb.keys())
    only_b = Counter(mb[k].get("Action", "") for k in mb.keys() - ma.keys())
    print(f"  Rows matched: {len(both)} | identical: {len(same)} | differing: {len(diff)}")
    if fields:
        print(f"  Fields that differ (count of rows): {dict(fields)}")
    print(f"  Only in API file, by Action: {dict(only_a) or 'none'}")
    print(f"  Only in manual file, by Action: {dict(only_b) or 'none'}")
    print("  (Rows only in one file are expected where the two cover different periods or were run at different times.)")


if __name__ == "__main__":
    main()
