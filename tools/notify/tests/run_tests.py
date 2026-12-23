#!/usr/bin/env python3
"""Synthetic tests for tools/notify. No network, no real credentials.

Usage:  PN_TEST_DIR=<empty scratch folder> python3 -I -B tools/notify/tests/run_tests.py

- Catalogue: every event renders; messages contain no amounts, currency signs or account-like
  identifiers; arguments are validated.
- Sending (in-process, fake network): only https://api.pushover.net, retries only temporary
  failures, refusals are permanent, secrets never appear in output.
- CLI: dry run needs no credentials; refusals without owner-only credentials.
- Credential script: hidden input written 600 in a 700 folder; bad input saves nothing.
"""
import contextlib, importlib.util, io, json, os, re, shutil, stat, subprocess, sys, urllib.error, urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
TOOLS = os.path.dirname(HERE)
T = os.environ.get("PN_TEST_DIR") or sys.exit("set PN_TEST_DIR to an empty scratch folder")
if os.path.realpath(T).startswith(os.path.realpath(os.path.expanduser("~/holdingshub-evidence"))):
    sys.exit("PN_TEST_DIR must not be inside the evidence store")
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


def py(*args):
    return subprocess.run([sys.executable, "-I", "-B", os.path.join(TOOLS, "pushover_notify.py"), *args],
                          env=ENV, capture_output=True, text=True, timeout=60)


def sh(stdin=""):
    return subprocess.run(["bash", os.path.join(TOOLS, "set-pushover-credentials.sh")], env=ENV, input=stdin,
                          capture_output=True, text=True, timeout=60)


spec = importlib.util.spec_from_file_location("pn", os.path.join(TOOLS, "pushover_notify.py"))
pn = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pn)

# ---------------------------------------------------------------- catalogue
ARGS = {"broker": "IBKR", "date": "2026-12-17", "days": 30}
for ev, (needs, _) in sorted(pn.CATALOGUE.items()):
    kw = {k: ARGS[k] for k in needs}
    try:
        msg = pn.render(ev, **kw)
        ok = True
    except Exception as e:
        msg, ok = str(e), False
    rest = msg.replace("2026-12-17", "").replace(" 30 day", "")
    check(f"event {ev}: renders without amounts or identifiers",
          ok and not re.search(r"\d", rest) and not re.search(r"[£$€]", msg) and not re.search(r"\bU\d", msg)
          and "{" not in msg and len(msg) <= 1024, msg)
check("catalogue covers the agreed notification types", {
    "action_new_asset", "action_review", "action_transfer", "retrieval_failed", "access_rejected", "report_refused",
    "reports_not_aligned", "coverage_gap", "reconciliation_mismatch", "new_reconciling_item", "held_run", "job_crashed",
    "no_success_3_days", "weekly_health_ok", "weekly_health_attention", "token_expiring", "daily_success", "test",
    "attempt_failed", "recovery_failed",
} <= set(pn.CATALOGUE))


def refused(fn):
    try:
        fn()
        return False
    except pn.NotifyError as e:
        return e.kind == "permanent"


check("missing broker refused", refused(lambda: pn.render("action_review")))
check("unexpected date refused", refused(lambda: pn.render("action_review", broker="IBKR", date="2026-12-17")))
check("unknown broker refused", refused(lambda: pn.render("action_review", broker="ETORO")))
check("broker with injected text refused", refused(lambda: pn.render("action_review", broker="IBKR U1234567")))
check("malformed date refused", refused(lambda: pn.render("daily_success", broker="IBKR", date="17/12/2026")))
check("date with extra text refused", refused(lambda: pn.render("daily_success", broker="IBKR", date="2026-12-17 £5")))
check("days out of range refused", refused(lambda: pn.render("token_expiring", broker="IBKR", days=401)))
check("unknown event refused", refused(lambda: pn.render("anything_goes")))

# ---------------------------------------------------------------- sending (fake network)
CONF = os.path.join(HOME, ".config", "holdingshub-dev")
TOK, USER = "a" * 29 + "1", "u" * 29 + "2"


class FakeResp:
    def __init__(self, b): self.b = b
    def read(self): return self.b
    def __enter__(self): return self
    def __exit__(self, *a): return False


def write_creds(body, mode=0o600):
    os.makedirs(CONF, mode=0o700, exist_ok=True)
    p = os.path.join(CONF, "pushover.env")
    with open(p, "w") as f:
        f.write(body)
    os.chmod(p, mode)
    pn.CRED = p


def fake_run(argv, responses):
    calls, sleeps, seq = [], [], list(responses)
    real = pn.urllib.request.urlopen

    def fake(req, timeout=None):
        calls.append((req.full_url, urllib.parse.parse_qs(req.data.decode())))
        r = seq.pop(0)
        if isinstance(r, Exception):
            raise r
        return FakeResp(r)
    pn.urllib.request.urlopen = fake
    pn._secret.clear()
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            code, res, _ = pn.run(argv, sleep=sleeps.append, log=lambda *_: None)
    finally:
        pn.urllib.request.urlopen = real
    return code, res, calls, sleeps


def herr(c):
    return urllib.error.HTTPError(pn.API_URL, c, "e", {}, None)


OK = b'{"status":1,"request":"req-1"}'
write_creds(f"PUSHOVER_APP_TOKEN={TOK}\nPUSHOVER_USER_KEY={USER}\n")
code, res, calls, sleeps = fake_run(["action_new_asset", "--broker", "IBKR"], [OK])
check("send: exit 0, one request, no retry", code == 0 and res.get("sent") and len(calls) == 1 and not sleeps, str(res))
url, form = calls[0]
check("send: only https://api.pushover.net", url == "https://api.pushover.net/1/messages.json")
check("send: posts the catalogue message and title", form.get("message") == [pn.render("action_new_asset", broker="IBKR")]
      and form.get("title") == ["HoldingsHub"])
check("send: credentials in the POST body only, never in the URL or result", form.get("token") == [TOK] and form.get("user") == [USER]
      and TOK not in url and TOK not in json.dumps(res) and USER not in json.dumps(res))

code, res, calls, sleeps = fake_run(["test"], [herr(500), herr(502), OK])
check("send: temporary failures retried then sent", code == 0 and len(calls) == 3 and sleeps == [5, 15], str(res))
code, res, calls, sleeps = fake_run(["test"], [herr(503), herr(503), herr(503)])
check("send: temporary failure after all attempts -> exit 75", code == 75 and res["kind"] == "temporary" and len(calls) == 3, str(res))
code, res, calls, _ = fake_run(["test"], [urllib.error.URLError("reset"), urllib.error.URLError("reset"), OK])
check("send: network errors retried", code == 0 and len(calls) == 3, str(res))
code, res, calls, _ = fake_run(["test"], [herr(400)])
check("send: HTTP 400 refused permanently, not retried", code == 2 and len(calls) == 1, str(res))
code, res, calls, _ = fake_run(["test"], [b'{"status":0,"errors":["application token is invalid"]}'])
check("send: Pushover status 0 -> permanent", code == 2 and res["code"] == "refused", str(res))
code, res, calls, _ = fake_run(["test"], [herr(429), OK])
check("send: HTTP 429 treated as temporary", code == 0 and len(calls) == 2, str(res))
code, res, _, _ = fake_run(["test"], [urllib.error.URLError(f"x {TOK} y")] * 3)
check("send: secrets scrubbed from errors", TOK not in json.dumps(res) and "***" in res["message"], str(res))

real_url = pn.API_URL
pn.API_URL = "https://api.pushover.net.evil.example/1/messages.json"
code, res, calls, _ = fake_run(["test"], [OK])
pn.API_URL = real_url
check("send: credentials never sent to a host other than api.pushover.net", code == 2 and res["code"] == "unsafe_url" and not calls, str(res))
real_post = pn.post_once
def leaky(tok, user, message, title="HoldingsHub"):
    raise pn.NotifyError("permanent", "refused", f"server said {tok} / {user}")
pn.post_once = leaky
code, res, _, _ = fake_run(["test"], [])
pn.post_once = real_post
check("send: any error text is scrubbed of both secrets (outer scrub)", TOK not in json.dumps(res) and USER not in json.dumps(res), str(res))
code, res, calls, _ = fake_run(["action_review", "--broker", "IBKR", "--dry-run"], [])
check("dry run: no request, message returned", code == 0 and not calls and res["sent"] is False and "IBKR" in res["message"], str(res))
code, res, calls, _ = fake_run(["weekly_health_ok", "--broker", "IBKR", "--date", "2026-12-17"], [OK])
check("send: weekly health with date", code == 0 and "2026-12-17" in calls[0][1]["message"][0], str(res))
code, res, calls, _ = fake_run(["token_expiring", "--broker", "IBKR", "--days", "x7"], [])
check("bad --days refused before sending", code == 2 and not calls, str(res))

write_creds(f"PUSHOVER_APP_TOKEN={TOK}\nPUSHOVER_USER_KEY={USER}\n", 0o644)
code, res, calls, _ = fake_run(["test"], [])
check("send: group/world-readable credentials refused, no request", code == 2 and res["code"] == "config_permissions" and not calls, str(res))
write_creds(f"PUSHOVER_APP_TOKEN={TOK}\n")
code, res, calls, _ = fake_run(["test"], [])
check("send: incomplete credentials refused", code == 2 and res["code"] == "config_incomplete" and not calls, str(res))
shutil.rmtree(CONF)

# ---------------------------------------------------------------- CLI (subprocess; unreachable proxy guards the network)
r = py("test", "--json")
j = json.loads(r.stdout.strip().splitlines()[-1]) if r.stdout.strip() else {}
check("CLI: refuses without credentials (exit 2, JSON)", r.returncode == 2 and j.get("code") == "config_missing", r.stdout + r.stderr)
r = py("held_run", "--broker", "T212", "--dry-run")
check("CLI: dry run without credentials", r.returncode == 0 and "T212" in r.stdout, r.stdout + r.stderr)
r = py("--list")
check("CLI: --list names every event", r.returncode == 0 and all(e in r.stdout for e in pn.CATALOGUE), r.stdout)
r = py()
check("CLI: no event -> usage error exit 2", r.returncode == 2)

# ---------------------------------------------------------------- credential script
GOOD_T, GOOD_U = "t" * 30, "k" * 30
r = sh(f"{GOOD_T}\n{GOOD_U}\n")
p = os.path.join(CONF, "pushover.env")
check("credential script saves file", r.returncode == 0 and os.path.exists(p), r.stdout + r.stderr)
check("credential file is 600, folder 700", os.path.exists(p) and stat.S_IMODE(os.stat(p).st_mode) == 0o600
      and stat.S_IMODE(os.stat(CONF).st_mode) == 0o700)
check("credential script does not echo values", GOOD_T not in r.stdout + r.stderr and GOOD_U not in r.stdout + r.stderr)
r = sh("n\n")
check("existing credentials kept when not confirmed", "Unchanged" in r.stdout and GOOD_T in open(p).read())
os.remove(p)
for stdin, label in ((f"short\n{GOOD_U}\n", "short token"), (f"{GOOD_T}\nbad key with spaces 0000000000\n", "malformed user key"),
                     (f"{GOOD_T}\n{GOOD_T}\n", "identical token and key")):
    r = sh(stdin)
    check(f"credential script rejects {label}, nothing saved", r.returncode != 0 and not os.path.exists(p), r.stdout)

# ---------------------------------------------------------------- environment label and settings folder (production preparation)
write_creds(f"PUSHOVER_APP_TOKEN={TOK}\nPUSHOVER_USER_KEY={USER}\n")
code, res, calls, _ = fake_run(["action_new_asset", "--broker", "IBKR", "--env", "PROD"], [OK])
check("label: --env PROD titles the message 'HoldingsHub PROD', message unchanged", code == 0 and calls and calls[0][1].get("title") == ["HoldingsHub PROD"]
      and calls[0][1].get("message") == [pn.render("action_new_asset", broker="IBKR")], str(res))
code, res, calls, _ = fake_run(["action_new_asset", "--broker", "IBKR", "--env", "DEV"], [OK])
check("label: --env DEV titles the message 'HoldingsHub DEV'", code == 0 and calls and calls[0][1].get("title") == ["HoldingsHub DEV"], str(res))
code, res, calls, _ = fake_run(["action_new_asset", "--broker", "IBKR", "--env", "prod"], [OK])
check("label: any other environment is refused before sending", code == 2 and res.get("code") == "bad_arguments" and not calls, str(res))
r = py("daily_success", "--broker", "IBKR", "--date", "2026-12-23", "--env", "PROD", "--dry-run", "--json")
j = json.loads(r.stdout.strip().splitlines()[-1]) if r.stdout.strip() else {}
check("label: dry run shows the labelled title", r.returncode == 0 and j.get("title") == "HoldingsHub PROD", r.stdout + r.stderr)
ALT = os.path.join(T, "prod-conf")
env_alt = dict(ENV, HOLDINGSHUB_CONFIG_DIR=ALT)
r = subprocess.run(["bash", os.path.join(TOOLS, "set-pushover-credentials.sh")], env=env_alt, input=f"{GOOD_T}\n{GOOD_U}\n", capture_output=True, text=True, timeout=60)
check("settings folder: credential script writes to HOLDINGSHUB_CONFIG_DIR (600 in 700)", r.returncode == 0 and os.path.exists(os.path.join(ALT, "pushover.env"))
      and stat.S_IMODE(os.stat(os.path.join(ALT, "pushover.env")).st_mode) == 0o600 and stat.S_IMODE(os.stat(ALT).st_mode) == 0o700, r.stdout + r.stderr)
r = subprocess.run([sys.executable, "-I", "-B", "-c", "import importlib.util,sys;s=importlib.util.spec_from_file_location('p',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m);print(m.CRED)",
                    os.path.join(TOOLS, "pushover_notify.py")], env=env_alt, capture_output=True, text=True, timeout=60)
check("settings folder: the notifier reads HOLDINGSHUB_CONFIG_DIR/pushover.env", r.stdout.strip() == os.path.join(ALT, "pushover.env"), r.stdout + r.stderr)
r = subprocess.run([sys.executable, "-I", "-B", os.path.join(TOOLS, "pushover_notify.py"), "action_new_asset", "--broker", "IBKR", "--json"],
                   env=dict(ENV, HOLDINGSHUB_CONFIG_DIR="relative/dir"), capture_output=True, text=True, timeout=60)
check("settings folder: a relative HOLDINGSHUB_CONFIG_DIR is refused (exit 2), nothing sent", r.returncode == 2 and "absolute" in r.stdout + r.stderr, r.stdout + r.stderr)
r = subprocess.run(["bash", os.path.join(TOOLS, "set-pushover-credentials.sh")], env=dict(ENV, HOLDINGSHUB_CONFIG_DIR="relative/dir"), input=f"{GOOD_T}\n{GOOD_U}\n",
                   capture_output=True, text=True, timeout=60)
check("settings folder: the credential script refuses a relative folder", r.returncode == 2, r.stdout + r.stderr)

print(f"\n{sum(results)}/{len(results)} passed")
sys.exit(0 if all(results) else 1)
