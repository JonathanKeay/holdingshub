#!/usr/bin/env python3
"""Synthetic tests for tools/broker-retrieval. No network, no real data, no real credentials.

Usage:  BRT_TEST_DIR=<empty scratch folder> python3 -I -B tools/broker-retrieval/tests/run_tests.py

- Structure checkers: compatible / rejected layouts, unknown values, empty files, comparisons.
- Drift guards: checker column/action lists must equal the recovered Power Query (.m) definitions.
- Fetch scripts: refuse to run without an owner-only credentials file (exit before any request;
  an unreachable proxy is also set so that an accidental request could not leave the machine).
- Credential scripts: hidden-input files are written 600 in a 700 folder; bad input saves nothing.
"""
import csv, importlib.util, os, re, shutil, stat, subprocess, sys

HERE = os.path.dirname(os.path.abspath(__file__))
TOOLS = os.path.dirname(HERE)
REPO = os.path.dirname(os.path.dirname(TOOLS))
PQ = os.path.join(REPO, "importers", "powerquery")
T = os.environ.get("BRT_TEST_DIR") or sys.exit("set BRT_TEST_DIR to an empty scratch folder")
if os.path.realpath(T).startswith(os.path.realpath(os.path.expanduser("~/holdingshub-evidence"))):
    sys.exit("BRT_TEST_DIR must not be inside the evidence store")
shutil.rmtree(T, ignore_errors=True)
os.makedirs(T)
os.umask(0o077)
HOME = os.path.join(T, "home")
os.makedirs(HOME)
ENV = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": HOME, "LANG": "C.UTF-8",
       "https_proxy": "http://127.0.0.1:9", "HTTPS_PROXY": "http://127.0.0.1:9", "no_proxy": ""}

results = []


def check(name, ok, detail=""):
    results.append(ok)
    print(("PASS " if ok else "FAIL ") + name + (f"  [{detail[:300]}]" if detail and not ok else ""))


def py(script, *args):
    return subprocess.run([sys.executable, "-I", "-B", os.path.join(TOOLS, script), *args],
                          env=ENV, capture_output=True, text=True, timeout=60)


def sh(script, *args, stdin=""):
    return subprocess.run(["bash", os.path.join(TOOLS, script), *args], env=ENV, input=stdin,
                          capture_output=True, text=True, timeout=60)


def load(name):
    spec = importlib.util.spec_from_file_location(name, os.path.join(TOOLS, name + ".py"))
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


def write_csv(name, rows, quote_all=False):
    p = os.path.join(T, name)
    with open(p, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f, quoting=csv.QUOTE_ALL if quote_all else csv.QUOTE_MINIMAL)
        w.writerows(rows)
    return p


def m_list(path, var):
    text = open(path, encoding="utf-8").read()
    m = re.search(var + r"\s*=\s*\{(.*?)\}", text, re.S)
    return re.findall(r'"([^"]*)"', m.group(1)) if m else None


ibkr = load("ibkr_flex_structure")
t212 = load("t212_structure")

# ---------------------------------------------------------------- drift guards
ct = os.path.join(PQ, "ibkr", "IBKR_Combined_Transactions.m")
for var, sect in (("TradesFields", "Trades"), ("ForexPLFields", "ForexPL"), ("CashTxnFields", "CashTxn"),
                  ("TransfersFields", "Transfers"), ("CorporateActionsFields", "CorporateActions")):
    check(f"IBKR {sect} columns == {var} in PQ v5c", m_list(ct, var) == ibkr.SIG[sect])
sr = os.path.join(PQ, "t212", "T212_Source_Rows.m")
check("T212 data columns == DataColumns in PQ v4", m_list(sr, "DataColumns") == t212.DATA_COLUMNS)
check("T212 time columns == TimeColumns in PQ v4", m_list(sr, "TimeColumns") == t212.TIME_COLUMNS)
check("T212 required columns == RequiredColumns in PQ v4", m_list(sr, "RequiredColumns") == t212.REQUIRED)
eng = os.path.join(PQ, "t212", "T212_Engine.m")
acts = set()
for var in ("BuyActions", "SellActions", "SplitActions", "DividendActions", "CashActions"):
    acts |= set(m_list(eng, var) or [])
check("T212 known actions == action lists in PQ v4 engine", acts == t212.KNOWN_ACTIONS)

# ---------------------------------------------------------------- IBKR structure checker
S = ibkr.SIG


def blank(sect, **vals):
    return [vals.get(c, "") for c in S[sect]]


def ibkr_account(alias):
    return [S["Trades"], blank("Trades", AccountAlias=alias, Symbol="FAKE", **{"Buy/Sell": "BUY"},
                               DateTime="2026-01-05;10:00:00", AssetClass="STK"),
            S["ForexPL"], S["CorporateActions"],
            S["CashTxn"], blank("CashTxn", AccountAlias=alias, Type="Dividends", **{"Date/Time": "2026-02-01"}),
            S["Transfers"]]


good = write_csv("ibkr_good.csv", ibkr_account("FAKE_A") + ibkr_account("FAKE_B"), quote_all=True)
r = py("ibkr_flex_structure.py", good)
check("IBKR two-account file compatible", "STRUCTURE COMPATIBLE" in r.stdout, r.stdout + r.stderr)
check("IBKR two-account file: 10 sections found", r.stdout.count("header line") == 10, r.stdout)
check("IBKR output does not print alias values", "FAKE_A" not in r.stdout and "FAKE_B" not in r.stdout)

for name, rows, expect in (
    ("header/trailer layout", [["BOF", "x"]] + ibkr_account("FAKE_A"), "REJECT"),
    ("unrecognised section", ibkr_account("FAKE_A") + [["AccountAlias", "New", "Cols"], ["a", "b", "c"]], "UNRECOGNISED"),
    ("unhandled Cash type", ibkr_account("FAKE_A") + [S["CashTxn"], blank("CashTxn", AccountAlias="X", Type="Odd Type")], "NOT handled"),
    ("wrong-width row", ibkr_account("FAKE_A") + [S["Trades"], ["too", "short"]], "MalformedSection"),
):
    r = py("ibkr_flex_structure.py", write_csv(f"ibkr_{len(results)}.csv", rows))
    check(f"IBKR {name} flagged", expect in r.stdout and "NEEDS ATTENTION" in r.stdout, r.stdout)

r = py("ibkr_flex_structure.py", good, good)
check("IBKR compare identical", "IDENTICAL" in r.stdout, r.stdout)
partial = write_csv("ibkr_partial.csv", ibkr_account("FAKE_A"), quote_all=True)
r = py("ibkr_flex_structure.py", partial, good)
check("IBKR compare reports extra manual lines", "only in manual=" in r.stdout and "only in retrieved=0" in r.stdout, r.stdout)

# ---------------------------------------------------------------- T212 structure checker
H = ["Action", "Time (UTC)", "ISIN", "Ticker", "Name", "Notes", "ID", "No. of shares", "Price / share",
     "Currency (Price / share)", "Exchange rate", "Result", "Currency (Result)", "Total", "Currency (Total)"]


def trow(action, time, id_, total):
    return [action, time, "XX000", "FAKE", "Fake plc", "", id_, "1", "10", "GBP", "1", "", "GBP", total, "GBP"]


rows = [H, trow("Market buy", "2026-01-02 10:00:00+00:00", "EOF1", "10"),
        trow("Deposit", "2026-01-03T09:00:00.123Z", "D1", "100"),
        trow("Dividend (Dividend)", "2026-01-04 09:00:00", "", "1")]
tgood = write_csv("t212_good.csv", rows)
r = py("t212_structure.py", tgood)
check("T212 good file compatible", "STRUCTURE COMPATIBLE" in r.stdout and "Timestamps v4 would reject: 0" in r.stdout, r.stdout)
check("T212 dividend without ID reported", "Rows without ID" in r.stdout, r.stdout)
check("T212 output does not print IDs or names", "EOF1" not in r.stdout and "Fake plc" not in r.stdout)

r = py("t212_structure.py", write_csv("t212_extra.csv", [H + ["Merchant name"]] + [x + ["m"] for x in rows[1:]]))
check("T212 extra column reported", "['Merchant name']" in r.stdout, r.stdout)
r = py("t212_structure.py", write_csv("t212_act.csv", rows + [trow("Card debit", "2026-01-05 09:00:00", "C1", "-5")]))
check("T212 unknown action flagged", "!! Actions not handled" in r.stdout, r.stdout)
for name, rs in (
    ("non-UTC timestamp", [H, trow("Deposit", "2026-01-03 09:00:00+01:00", "D1", "100")]),
    ("missing Total column", [H[:13] + ["Currency (Total)"], trow("Deposit", "2026-01-03 09:00:00", "D1", "1")[:13] + ["GBP"]]),
    ("repeated column", [H + ["Name"], trow("Deposit", "2026-01-03 09:00:00", "D1", "1") + ["x"]]),
):
    r = py("t212_structure.py", write_csv(f"t212_{len(results)}.csv", rs))
    check(f"T212 {name} flagged", "NEEDS ATTENTION" in r.stdout, r.stdout)
empty = os.path.join(T, "t212_empty.csv")
open(empty, "wb").close()
r = py("t212_structure.py", empty)
check("T212 empty export accepted as no activity", "ACCEPTED by v4" in r.stdout, r.stdout)
r = py("t212_structure.py", write_csv("t212_hdr.csv", [H]))
check("T212 header-only export accepted as no activity", "ACCEPTED by v4" in r.stdout, r.stdout)

changed = [H, rows[1], trow("Deposit", "2026-01-03T09:00:00.123Z", "D1", "101"), rows[3]]
r = py("t212_structure.py", tgood, write_csv("t212_changed.csv", changed))
check("T212 compare: one differing row, field named", "differing: 1" in r.stdout and "'Total': 1" in r.stdout, r.stdout)
r = py("t212_structure.py", tgood, tgood)
check("T212 compare identical", "IDENTICAL" in r.stdout, r.stdout)

for t, ok in (("2026-01-01 10:00:00", True), ("2026-01-01T10:00:00.5Z", True), ("2026-01-01 10:00:00+00:00", True),
              ("2026-01-01 10:00:00+01:00", False), ("01/02/2026 10:00", False), ("", False)):
    check(f"v4 timestamp rule {t!r} -> {ok}", t212.v4_time_ok(t) is ok)

# ---------------------------------------------------------------- fetch scripts refuse safely
cfg = os.path.join(HOME, ".config", "holdingshub-dev")
r = py("ibkr_flex_fetch.py")
check("IBKR fetch refuses without credentials", r.returncode != 0 and "No credentials" in r.stderr, r.stderr)
r = py("t212_fetch.py", "ISA", "2026-01-01", "2026-01-31")
check("T212 fetch refuses without credentials", r.returncode != 0 and "No credentials" in r.stderr, r.stderr)
r = py("t212_fetch.py", "XYZ", "2026-01-01", "2026-01-31")
check("T212 fetch rejects unknown account", r.returncode != 0)
r = py("t212_fetch.py", "ISA", "2026-02-01", "2026-01-01")
check("T212 fetch rejects reversed dates", r.returncode != 0)

os.makedirs(cfg, mode=0o700)
for fname, body in (("ibkr-flex.env", "IBKR_FLEX_TOKEN=fake0000fake0000\nIBKR_FLEX_QUERY_ID=123456\n"),
                    ("t212-isa.env", "T212_API_KEY=fakekey000000\nT212_API_SECRET=fakesecret000\n")):
    p = os.path.join(cfg, fname)
    open(p, "w").write(body)
    os.chmod(p, 0o644)
r = py("ibkr_flex_fetch.py")
check("IBKR fetch refuses group/world-readable credentials", r.returncode != 0 and "Refusing" in r.stderr, r.stderr)
r = py("t212_fetch.py", "ISA", "2026-01-01", "2026-01-31")
check("T212 fetch refuses group/world-readable credentials", r.returncode != 0 and "Refusing" in r.stderr, r.stderr)
check("no secret echoed by refusals", "fake0000" not in r.stdout + r.stderr and "fakesecret" not in r.stdout + r.stderr)
shutil.rmtree(cfg)

# ---------------------------------------------------------------- credential entry scripts
r = sh("set-ibkr-flex-credentials.sh", stdin="faketoken0000000000\n123456\n")
p = os.path.join(cfg, "ibkr-flex.env")
check("IBKR credential script saves file", r.returncode == 0 and os.path.exists(p), r.stdout + r.stderr)
check("IBKR credential file is 600", os.path.exists(p) and stat.S_IMODE(os.stat(p).st_mode) == 0o600)
check("credential folder is 700", stat.S_IMODE(os.stat(cfg).st_mode) == 0o700)
check("IBKR credential script does not echo the token", "faketoken" not in r.stdout + r.stderr)
r = sh("set-ibkr-flex-credentials.sh", stdin="n\n")
check("IBKR existing credentials kept when not confirmed", "Unchanged" in r.stdout and "faketoken" in open(p).read())

r = sh("set-t212-credentials.sh", "TRD", stdin="samevalue0000\nsamevalue0000\n")
check("T212 identical key/secret rejected, nothing saved", r.returncode != 0 and not os.path.exists(os.path.join(cfg, "t212-trd.env")))
r = sh("set-t212-credentials.sh", "TRD", stdin="has space key\nsecret00000000\n")
check("T212 malformed key rejected", r.returncode != 0 and not os.path.exists(os.path.join(cfg, "t212-trd.env")))
r = sh("set-t212-credentials.sh", "TRD", stdin="fakekey0000000\nfakesecret0000\n")
p = os.path.join(cfg, "t212-trd.env")
check("T212 credential script saves TRD file 600", r.returncode == 0 and stat.S_IMODE(os.stat(p).st_mode) == 0o600, r.stdout + r.stderr)
r = sh("set-t212-credentials.sh", "BOTH")
check("T212 credential script rejects unknown account", r.returncode != 0)

print(f"\n{sum(results)}/{len(results)} passed")
sys.exit(0 if all(results) else 1)
