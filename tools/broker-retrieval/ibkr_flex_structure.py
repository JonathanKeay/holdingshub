#!/usr/bin/env python3
"""Compare an IBKR Flex CSV against the structure the IBKR Importer v5c Power Query requires.

Prints STRUCTURE ONLY: section order, header match, row counts, widths, category values
(Type / Buy-Sell / AssetClass / LevelOfDetail), date ranges, and which account role each
AccountAlias maps to. Never prints amounts, symbols, IDs or alias values.

Usage:
  python3 -I ibkr_flex_structure.py <retrieved.csv> [<manual-portal-download.csv>]
With a second file, also reports whether the two files are identical / how they differ (counts only).
"""
import csv, hashlib, io, json, os, sys
from collections import Counter, OrderedDict

# Exact signatures copied from importers/powerquery/ibkr/IBKR_Combined_Transactions.m (v5c)
SIG = OrderedDict([
    ("Trades", ["AccountAlias","Symbol","Buy/Sell","DateTime","Quantity","TradePrice","FXRateToBase","NetCash","AssetClass","Description","TradeID","IBCommission"]),
    ("ForexPL", ["AccountAlias","ReportDate","FunctionalCurrency","FXCurrency","ActivityDescription","DateTime","Quantity","Proceeds","Cost","RealizedP/L","Code","LevelOfDetail"]),
    ("CashTxn", ["AccountAlias","Symbol","Type","Date/Time","Multiplier","Amount","FXRateToBase","CurrencyPrimary","AssetClass","Description","TradeID"]),
    ("Transfers", ["AccountAlias","Symbol","Type","DateTime","Quantity","PositionAmount","FXRateToBase","CurrencyPrimary","AssetClass","Description","CashTransfer","Multiplier","PositionAmountInBase"]),
    ("CorporateActions", ["AccountAlias","CurrencyPrimary","AssetClass","Symbol","Description","Conid","ISIN","Report Date","Date/Time","ActionDescription","Amount","Proceeds","Value","Quantity","CostBasis","FifoPnlRealized","Code","Type","TransactionID","ActionID","LevelOfDetail"]),
])
# Values the v5c query handles; anything else would stop or be filtered by the query
HANDLED = {
    ("CashTxn", "Type"): {"Broker Interest Received", "Dividends", "Withholding Tax", "Other Fees", "Deposits/Withdrawals"},
    ("Transfers", "Type"): {"INTERCOMPANY", "ISA_UK", "INTERNAL"},
    ("CorporateActions", "Type"): {"RS"},
}
CATS = {"Trades": ["Buy/Sell", "AssetClass"], "CashTxn": ["Type", "AssetClass"], "Transfers": ["Type", "AssetClass"],
        "ForexPL": ["LevelOfDetail"], "CorporateActions": ["Type", "AssetClass", "LevelOfDetail"]}
DATES = {"Trades": "DateTime", "CashTxn": "Date/Time", "Transfers": "DateTime", "ForexPL": "ReportDate", "CorporateActions": "Report Date"}
PH = os.path.expanduser("~/holdingshub-evidence/extracted/PLACEHOLDERS-2026-12-14.json")


def alias_roles():
    try:
        p = json.load(open(PH, encoding="utf-8"))["placeholders"]
        return {p["<IBKR_ISA_ACCOUNT_ALIAS>"]: "ISA alias", p["<IBKR_TRD_ACCOUNT_ALIAS>"]: "TRD alias"}
    except Exception:
        return {}


def read_rows(path):
    raw = open(path, "rb").read()
    info = {"bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest(), "bom": raw.startswith(b"\xef\xbb\xbf"),
            "crlf": b"\r\n" in raw, "utf8": True}
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        info["utf8"] = False
        text = raw.decode("latin-1")
    return info, list(csv.reader(io.StringIO(text)))


def analyse(path):
    info, rows = read_rows(path)
    roles = alias_roles()
    out = [f"File: {os.path.basename(path)}",
           f"  bytes={info['bytes']} sha256={info['sha256'][:16]}... utf8={info['utf8']} BOM={info['bom']} CRLF={info['crlf']} lines={len(rows)}"]
    if rows and rows[0] and rows[0][0] in ("BOF", "BOA", "BOS", "HEADER", "DATA"):
        out.append("  !! File uses header/trailer or section-code records - the v5c query would REJECT this layout.")
    blocks, cur, problems = [], None, []
    for i, r in enumerate(rows, 1):
        match = [k for k, v in SIG.items() if r == v]
        if match:
            cur = {"type": match[0], "line": i, "data": []}
            blocks.append(cur)
        elif cur is None:
            problems.append(f"line {i}: content before first recognised section header (query would stop)")
        elif r and r[0] in ("AccountAlias", "ClientAccountID"):
            problems.append(f"line {i}: UNRECOGNISED section header ({len(r)} cols) (query would stop)")
            cur = {"type": None, "line": i, "data": []}
        elif cur["type"] is None:
            continue
        else:
            cur["data"].append(r)
    blocks = [b for b in blocks if b["type"]]
    out.append(f"  Sections found (in order): {', '.join(b['type'] for b in blocks) or 'NONE'}")
    missing = [k for k in SIG if k not in {b['type'] for b in blocks}]
    if missing:
        out.append(f"  Sections absent: {', '.join(missing)} (absent = no rows that period, or not in query)")
    for b in blocks:
        hdr = SIG[b["type"]]
        bad = sum(1 for r in b["data"] if len(r) != len(hdr))
        out.append(f"  [{b['type']}] header line {b['line']}, {len(b['data'])} rows, wrong-width rows={bad}")
        if bad:
            problems.append(f"[{b['type']}] {bad} row(s) with the wrong number of fields (query would stop: IBKR.MalformedSection)")
        recs = [dict(zip(hdr, r)) for r in b["data"] if len(r) == len(hdr)]
        acc = Counter(roles.get(x["AccountAlias"], "UNKNOWN alias") for x in recs)
        out.append(f"      AccountAlias roles: {dict(acc)}")
        dc = DATES[b["type"]]
        ds = sorted(x[dc][:10] for x in recs if x[dc])
        if ds:
            out.append(f"      {dc} range: {ds[0]} .. {ds[-1]}")
        for c in CATS[b["type"]]:
            vals = Counter(x[c] for x in recs)
            out.append(f"      {c}: {dict(vals)}")
            h = HANDLED.get((b["type"], c))
            if h:
                unh = set(vals) - h
                if unh:
                    out.append(f"      !! {c} values NOT handled by v5c: {sorted(unh)}")
    for p in problems[:20]:
        out.append("  !! " + p)
    if len(problems) > 20:
        out.append(f"  !! ... {len(problems) - 20} more problems")
    verdict = "STRUCTURE COMPATIBLE with v5c" if blocks and not problems and not any(
        "!!" in l for l in out) else "NEEDS ATTENTION (see !! lines)"
    out.append(f"  Verdict: {verdict}")
    return out, rows, info


def main():
    if len(sys.argv) not in (2, 3):
        sys.exit(__doc__)
    a, rows_a, info_a = analyse(sys.argv[1])
    print("\n".join(a))
    if len(sys.argv) == 3:
        b, rows_b, info_b = analyse(sys.argv[2])
        print("\n".join(b))
        print("Comparison:")
        if info_a["sha256"] == info_b["sha256"]:
            print("  Files are byte-for-byte IDENTICAL.")
        else:
            ca, cb = Counter(map(tuple, rows_a)), Counter(map(tuple, rows_b))
            print(f"  Not byte-identical. Lines in both={sum((ca & cb).values())}, only in retrieved={sum((ca - cb).values())}, only in manual={sum((cb - ca).values())}")
            print("  (Differences in the latest day's rows are expected if the two were run at different times.)")


if __name__ == "__main__":
    main()
