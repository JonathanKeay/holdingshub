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

# ---------------------------------------------------------------- fetcher: automation mode (in-process, fake network)
import contextlib, io, json, urllib.error

TOKEN = "faketok1234567890abc"
ENVL = lambda inner: ("<FlexStatementResponse timestamp='x'>" + inner + "</FlexStatementResponse>").encode()
SEND_OK = ENVL("<Status>Success</Status><ReferenceCode>999</ReferenceCode>"
               "<Url>https://gdcdyn.interactivebrokers.com/Universal/servlet/FlexStatementService.GetStatement</Url>")
send_fail = lambda code: ENVL(f"<Status>Fail</Status><ErrorCode>{code}</ErrorCode><ErrorMessage>msg {code}</ErrorMessage>")
get_wait = lambda code: ENVL(f"<Status>Warn</Status><ErrorCode>{code}</ErrorCode><ErrorMessage>wait</ErrorMessage>")
V2_BODY = b'"BOF","U0000001","HoldingsHub Export v2","5","2025-12-18","2026-12-17","2026-12-18;10:16:01","100","100"\n"EOF"'
CTL_BODY = b'"BOF","U0000001","HoldingsHub Control","3","2026-12-17","2026-12-17","2026-12-18;10:16:12","100","100"\n"EOF"'
ORIG_BODY = b'"ClientAccountID","AccountAlias"\n"a","b"\n'


class FakeResp:
    def __init__(self, b): self.b = b
    def read(self): return self.b
    def __enter__(self): return self
    def __exit__(self, *a): return False


def fetch_env(home):
    """A fresh fetcher module bound to a fake HOME with owner-only config."""
    m = load("ibkr_flex_fetch")
    conf = os.path.join(home, ".config", "holdingshub-dev")
    os.makedirs(conf, mode=0o700, exist_ok=True)
    m.CONF_DIR = conf
    m.CRED = os.path.join(conf, "ibkr-flex.env")
    m.QUERIES = os.path.join(conf, "ibkr-flex-queries.env")
    m.EVIDENCE_DIR = os.path.join(home, "evidence", "ibkr-flex")
    with open(m.CRED, "w") as f:
        f.write(f"IBKR_FLEX_TOKEN={TOKEN}\nIBKR_FLEX_QUERY_ID=111111\n")
    os.chmod(m.CRED, 0o600)
    with open(m.QUERIES, "w") as f:
        f.write("IBKR_FLEX_QUERY_V2=2222222\nIBKR_FLEX_QUERY_CONTROL=3333333\nIBKR_FLEX_TOKEN_EXPIRES=\n")
    os.chmod(m.QUERIES, 0o600)
    return m


def fake_run(m, argv, responses):
    """Run m.run with urlopen replaced by a scripted sequence; returns (code, res, calls, sleeps)."""
    calls, sleeps, seq = [], [], list(responses)
    real = m.urllib.request.urlopen

    def fake(req, timeout=None):
        calls.append(req.full_url)
        r = seq.pop(0)
        if isinstance(r, Exception):
            raise r
        return FakeResp(r)
    m.urllib.request.urlopen = fake
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            code, res, _ = m.run(argv, log=lambda *_: None, sleep=sleeps.append)
    finally:
        m.urllib.request.urlopen = real
    return code, res, calls, sleeps


def outdir(name):
    d = os.path.join(T, name)
    os.makedirs(d, mode=0o700)
    return d


def http_err(code):
    return urllib.error.HTTPError("https://x.interactivebrokers.com", code, "e", {}, None)


FH = os.path.join(T, "fetchhome")
m = fetch_env(FH)
od = outdir("out-v2")
code, res, calls, sleeps = fake_run(m, ["--role", "v2", "--out-dir", od], [SEND_OK, V2_BODY])
saved = res.get("path", "")
check("fetch v2: saved, exit 0", code == 0 and res["ok"] and os.path.dirname(saved) == od, str(res))
check("fetch v2: file read-only 0400, bytes unchanged",
      os.path.exists(saved) and stat.S_IMODE(os.stat(saved).st_mode) == 0o400 and open(saved, "rb").read() == V2_BODY)
check("fetch v2: sha256 and timestamps reported", res.get("sha256") == __import__("hashlib").sha256(V2_BODY).hexdigest()
      and res.get("requested_utc", "").endswith("Z") and res.get("received_utc", "").endswith("Z"))
check("fetch v2: query id from queries file (q=2222222), not the credentials file", "q=2222222" in calls[0] and "111111" not in calls[0])
check("fetch v2: only https IBKR hosts contacted", all(c.startswith("https://") and ".interactivebrokers.com/" in c for c in calls))
check("fetch v2: result has no token", TOKEN not in json.dumps(res))

code, res, calls, _ = fake_run(m, ["--role", "control", "--out-dir", outdir("out-ctl")], [SEND_OK, CTL_BODY])
check("fetch control: saved, q=3333333", code == 0 and "q=3333333" in calls[0] and res["path"].endswith(".csv")
      and "ibkr-control-" in res["path"], str(res))

code, res, _, sleeps = fake_run(m, ["--role", "v2", "--out-dir", outdir("out-wait")], [SEND_OK, get_wait("1019"), get_wait("1019"), V2_BODY])
check("fetch: 'still generating' polled then saved", code == 0 and len(sleeps) == 3, str(res))

code, res, _, _ = fake_run(m, ["--role", "v2", "--out-dir", outdir("out-never")], [SEND_OK] + [get_wait("1019")] * m.POLL_MAX)
check("fetch: never ready -> temporary (75), nothing saved", code == 75 and res["code"] == "not_ready" and not os.listdir(os.path.join(T, "out-never")), str(res))

for c, want in (("1012", 2), ("1015", 2), ("1014", 2), ("1018", 75), ("1001", 75)):
    code, res, _, _ = fake_run(m, ["--role", "v2", "--out-dir", outdir(f"out-send-{c}")], [send_fail(c)])
    check(f"fetch: SendRequest code {c} -> exit {want}", code == want and not os.listdir(os.path.join(T, f"out-send-{c}")), str(res))
code, res, _, _ = fake_run(m, ["--role", "v2", "--out-dir", outdir("out-get-1003")], [SEND_OK, get_wait("1003")])
check("fetch: GetStatement non-retryable code -> permanent", code == 2 and res["code"] == "ibkr_refused", str(res))

for err, want, label in ((http_err(503), 75, "HTTP 503"), (http_err(429), 75, "HTTP 429"), (http_err(403), 2, "HTTP 403"),
                         (urllib.error.URLError("connection reset"), 75, "network error"), (TimeoutError("timed out"), 75, "timeout")):
    code, res, _, _ = fake_run(m, ["--role", "v2", "--out-dir", outdir("out-" + label.replace(" ", ""))], [err])
    check(f"fetch: {label} -> exit {want}", code == want, str(res))

code, res, _, _ = fake_run(m, ["--role", "v2", "--out-dir", outdir("out-leak")], [urllib.error.URLError(f"bad {TOKEN} here")])
check("fetch: token scrubbed from error messages", TOKEN not in json.dumps(res) and "***" in res["message"], str(res))

code, res, _, _ = fake_run(m, ["--role", "v2", "--out-dir", outdir("out-swap")], [SEND_OK, CTL_BODY])
check("fetch: control report under role v2 refused (wrong_report), nothing saved",
      code == 2 and res["code"] == "wrong_report" and not os.listdir(os.path.join(T, "out-swap")), str(res))
code, res, _, _ = fake_run(m, ["--role", "control", "--out-dir", outdir("out-orig")], [SEND_OK, ORIG_BODY])
check("fetch: non-BOF report under a role refused, nothing saved",
      code == 2 and res["code"] == "wrong_report" and not os.listdir(os.path.join(T, "out-orig")), str(res))
code, res, _, _ = fake_run(m, ["--role", "v2", "--out-dir", outdir("out-tok")], [SEND_OK, V2_BODY + TOKEN.encode()])
check("fetch: report containing the token refused under a role, nothing saved",
      code == 2 and res["code"] == "token_in_report" and not os.listdir(os.path.join(T, "out-tok")), str(res))

code, res, _, _ = fake_run(m, ["--role", "v2", "--out-dir", outdir("out-leak2")],
                          [ENVL(f"<Status>Fail</Status><ErrorCode>1012</ErrorCode><ErrorMessage>echo {TOKEN}</ErrorMessage>")])
check("fetch: token scrubbed from an IBKR error message (outer scrub)", code == 2 and TOKEN not in json.dumps(res), str(res))
evil = ENVL("<Status>Success</Status><ReferenceCode>1</ReferenceCode><Url>http://example.invalid/steal</Url>")
code, res, calls, _ = fake_run(m, ["--role", "v2", "--out-dir", outdir("out-evil")], [evil])
check("fetch: non-IBKR statement URL refused before any request with the token", code == 2 and res["code"] == "unsafe_url" and len(calls) == 1, str(res))

code, res, calls, _ = fake_run(m, [], [SEND_OK, ORIG_BODY])
check("fetch feasibility mode unchanged: original query id, evidence folder, ibkr-flex-*.csv",
      code == 0 and "q=111111" in calls[0] and os.path.dirname(res["path"]) == m.EVIDENCE_DIR
      and os.path.basename(res["path"]).startswith("ibkr-flex-") and res["role"] is None, str(res))
code, res, _, _ = fake_run(m, ["--role", "v2"], [SEND_OK, V2_BODY])
check("fetch role default folder is <evidence>/ibkr-flex/<role>, 700",
      code == 0 and os.path.dirname(res["path"]) == os.path.join(m.EVIDENCE_DIR, "v2")
      and stat.S_IMODE(os.stat(os.path.join(m.EVIDENCE_DIR, "v2")).st_mode) == 0o700, str(res))

bad = os.path.join(T, "out-open"); os.makedirs(bad); os.chmod(bad, 0o755)
code, res, calls, _ = fake_run(m, ["--role", "v2", "--out-dir", bad], [])
check("fetch: group/world-readable output folder refused before any request", code == 2 and res["code"] == "out_dir" and not calls, str(res))
link = os.path.join(T, "out-link"); os.symlink(od, link)
code, res, calls, _ = fake_run(m, ["--role", "v2", "--out-dir", link], [])
check("fetch: output folder that is a link refused", code == 2 and res["code"] == "out_dir" and not calls, str(res))
code, res, calls, _ = fake_run(m, ["--role", "v2", "--out-dir", os.path.join(T, "nope")], [])
check("fetch: missing output folder refused", code == 2 and res["code"] == "out_dir" and not calls, str(res))
for argv, label in ((["--role", "x"], "unknown role"), (["--out-dir", od], "--out-dir without role"), (["--bogus"], "unknown option")):
    code, res, calls, _ = fake_run(m, argv, [])
    check(f"fetch: {label} refused (usage, exit 2)", code == 2 and res["code"] == "usage" and not calls, str(res))

os.chmod(m.QUERIES, 0o644)
code, res, calls, _ = fake_run(m, ["--role", "v2", "--out-dir", od], [])
check("fetch: group/world-readable queries file refused", code == 2 and res["code"] == "config_permissions" and not calls, str(res))
with open(m.QUERIES, "w") as f:
    f.write("IBKR_FLEX_QUERY_V2=abc\n")
os.chmod(m.QUERIES, 0o600)
code, res, calls, _ = fake_run(m, ["--role", "v2", "--out-dir", od], [])
check("fetch: non-numeric query id refused", code == 2 and res["code"] == "config_incomplete" and not calls, str(res))
code, res, calls, _ = fake_run(m, ["--role", "control", "--out-dir", od], [])
check("fetch: missing control query id refused", code == 2 and res["code"] == "config_incomplete" and not calls, str(res))
os.remove(m.QUERIES)
code, res, calls, _ = fake_run(m, ["--role", "v2", "--out-dir", od], [])
check("fetch: missing queries file refused", code == 2 and res["code"] == "config_missing" and not calls, str(res))

r = py("ibkr_flex_fetch.py", "--role", "v2", "--json")
try:
    j = json.loads(r.stdout.strip().splitlines()[-1])
except Exception:
    j = {}
check("fetch CLI --json: last line is JSON, permanent failure exit 2 without credentials",
      r.returncode == 2 and j.get("ok") is False and j.get("kind") == "permanent", r.stdout + r.stderr)

# ---------------------------------------------------------------- settings folder (production preparation)
ALT = os.path.join(T, "prod-conf")
probe = "import importlib.util,sys;s=importlib.util.spec_from_file_location('f',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m);print(m.CONF_DIR_OK, m.CRED, m.QUERIES)"
r = subprocess.run([sys.executable, "-I", "-B", "-c", probe, os.path.join(TOOLS, "ibkr_flex_fetch.py")], env=dict(ENV, HOLDINGSHUB_CONFIG_DIR=ALT), capture_output=True, text=True, timeout=60)
check("settings folder: the fetcher reads HOLDINGSHUB_CONFIG_DIR", r.stdout.split() == ["True", os.path.join(ALT, "ibkr-flex.env"), os.path.join(ALT, "ibkr-flex-queries.env")], r.stdout + r.stderr)
r = subprocess.run([sys.executable, "-I", "-B", "-c", probe, os.path.join(TOOLS, "ibkr_flex_fetch.py")], env=ENV, capture_output=True, text=True, timeout=60)
check("settings folder: default unchanged (~/.config/holdingshub-dev)", r.stdout.split()[1:2] == [os.path.join(HOME, ".config", "holdingshub-dev", "ibkr-flex.env")], r.stdout + r.stderr)
r = subprocess.run([sys.executable, "-I", "-B", os.path.join(TOOLS, "ibkr_flex_fetch.py"), "--role", "v2", "--json"], env=dict(ENV, HOLDINGSHUB_CONFIG_DIR="relative/dir"),
                   capture_output=True, text=True, timeout=60)
try:
    j = json.loads(r.stdout.strip().splitlines()[-1])
except Exception:
    j = {}
check("settings folder: a relative HOLDINGSHUB_CONFIG_DIR is refused before any request", r.returncode == 2 and j.get("code") == "config_dir", r.stdout + r.stderr)
r = subprocess.run(["bash", os.path.join(TOOLS, "set-ibkr-flex-credentials.sh")], env=dict(ENV, HOLDINGSHUB_CONFIG_DIR="relative/dir"), input="x\n",
                   capture_output=True, text=True, timeout=60)
check("settings folder: the credential script refuses a relative folder", r.returncode == 2, r.stdout + r.stderr)

print(f"\n{sum(results)}/{len(results)} passed")
sys.exit(0 if all(results) else 1)
