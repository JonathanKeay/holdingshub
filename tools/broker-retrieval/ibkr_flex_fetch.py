#!/usr/bin/env python3
"""IBKR Flex Web Service (v3): retrieve a saved Flex Query exactly as configured in the portal.

Read-only towards IBKR: runs a saved query (period, sections, columns, format as saved).
Changes nothing at IBKR, in HoldingsHub or in any database.

Two ways to run it:

  python3 -I ibkr_flex_fetch.py
      Feasibility mode (unchanged): the query id in ibkr-flex.env (the original combined
      query), saved to ~/holdingshub-evidence/reports/ibkr-flex/.

  python3 -I ibkr_flex_fetch.py --role v2|control [--out-dir DIR] [--json]
      Automation mode (ingestion step 4): the HoldingsHub Export v2 or HoldingsHub Control
      query. The token still comes from ibkr-flex.env (its query id is ignored); the query
      id comes from ibkr-flex-queries.env (IBKR_FLEX_QUERY_V2 / IBKR_FLEX_QUERY_CONTROL).
      The report must start with a BOF record naming the expected query, so swapped or
      wrong query ids are refused before anything is saved.
      --out-dir: an existing owner-only (700) folder, not a link. Default:
                 ~/holdingshub-evidence/reports/ibkr-flex/<role>/
      --json:    the last line of stdout is one JSON object (no secrets, no report content).

Exit codes (automation mode and feasibility mode alike):
   0  saved
  75  temporary failure (network, IBKR busy or still generating, HTTP 5xx/429): retry later
   2  permanent failure (credentials, token or query rejected, wrong report, bad arguments):
      retrying will not help; a person must act

Security:
  - token/query ids read from owner-only (600) files; the token is never placed on a command
    line, never printed, never logged, and only ever sent over HTTPS to *.interactivebrokers.com
  - report saved owner-only, read-only (0400), exclusive create (never overwrites)
  - prints only metadata (path, size, sha256, line count), never report content
"""
import hashlib, json, os, stat, sys, time, urllib.error, urllib.parse, urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone

# Owner-only settings folder: HOLDINGSHUB_CONFIG_DIR (absolute; production sets it), else ~/.config/holdingshub-dev.
CONF_DIR = os.environ.get("HOLDINGSHUB_CONFIG_DIR") or os.path.expanduser("~/.config/holdingshub-dev")
CONF_DIR_OK = os.path.isabs(CONF_DIR)  # a relative folder is refused when the credentials are read
CRED = os.path.join(CONF_DIR, "ibkr-flex.env")
QUERIES = os.path.join(CONF_DIR, "ibkr-flex-queries.env")
EVIDENCE_DIR = os.path.expanduser("~/holdingshub-evidence/reports/ibkr-flex")
SEND_URL = "https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService/SendRequest"
UA = "holdingshub-dev-flex/1.1"
POLL_EVERY_S, POLL_MAX = 15, 20          # max ~5 min; well inside IBKR rate limits
# IBKR Flex Web Service codes that mean "busy / not ready / try again later".
RETRYABLE = {"1001", "1004", "1005", "1006", "1007", "1008", "1009", "1018", "1019", "1021"}
# Automation roles: key in ibkr-flex-queries.env and the query name IBKR writes in the BOF record.
ROLES = {
    "v2": ("IBKR_FLEX_QUERY_V2", "HoldingsHub Export v2"),
    "control": ("IBKR_FLEX_QUERY_CONTROL", "HoldingsHub Control"),
}
EXIT_OK, EXIT_PERMANENT, EXIT_TEMPORARY = 0, 2, 75

_secret = []


class FetchError(Exception):
    def __init__(self, kind, code, message):
        super().__init__(message)
        self.kind, self.code, self.message = kind, code, message


def perm(code, msg):
    return FetchError("permanent", code, msg)


def temp(code, msg):
    return FetchError("temporary", code, msg)


def scrub(s):
    s = str(s)
    for v in _secret:
        if v:
            s = s.replace(v, "***")
    return s


def read_owner_only(path, missing_msg):
    try:
        st = os.stat(path)
    except FileNotFoundError:
        raise perm("config_missing", missing_msg)
    if st.st_uid != os.getuid() or stat.S_IMODE(st.st_mode) & 0o077:
        raise perm("config_permissions", f"{path} must be owned by you with permissions 600. Refusing to use it.")
    vals = {}
    with open(path, encoding="utf-8") as f:
        for line in f:
            if "=" in line:
                k, v = line.strip().split("=", 1)
                vals[k.strip()] = v.strip()
    return vals


def load_creds(role):
    """Token from ibkr-flex.env; query id from it (feasibility) or from ibkr-flex-queries.env (role)."""
    if not CONF_DIR_OK:
        raise perm("config_dir", "HOLDINGSHUB_CONFIG_DIR must be an absolute path.")
    vals = read_owner_only(CRED, f"No credentials file at {CRED}. Run set-ibkr-flex-credentials.sh first.")
    tok = vals.get("IBKR_FLEX_TOKEN", "")
    if not tok:
        raise perm("config_incomplete", "Credentials file is incomplete.")
    _secret.append(tok)
    if role is None:
        qid = vals.get("IBKR_FLEX_QUERY_ID", "")
        if not qid:
            raise perm("config_incomplete", "Credentials file is incomplete.")
        return tok, qid
    key = ROLES[role][0]
    qid = read_owner_only(QUERIES, f"No query file at {QUERIES}. Create it as described in the README.").get(key, "")
    if not qid.isdigit():
        raise perm("config_incomplete", f"{key} is missing or not a number in {QUERIES}.")
    return tok, qid


def safe_ibkr_url(url):
    p = urllib.parse.urlparse(url)
    host = (p.hostname or "").lower()
    return p.scheme == "https" and (host == "interactivebrokers.com" or host.endswith(".interactivebrokers.com"))


def get(url, params):
    if not safe_ibkr_url(url):
        raise perm("unsafe_url", "Refusing to send token to a non-IBKR/non-HTTPS URL.")
    full = url + "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(full, headers={"User-Agent": UA})
    host = urllib.parse.urlparse(url).hostname
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.read()
    except urllib.error.HTTPError as e:
        if e.code >= 500 or e.code == 429:
            raise temp("http_error", f"HTTP {e.code} from {host}")
        raise perm("http_error", f"HTTP {e.code} from {host}")
    except Exception as e:  # network, TLS, timeout
        raise temp("network", f"Request failed: {type(e).__name__}: {scrub(e)}")


def parse_resp(body):
    """Return dict if body is a FlexStatementResponse envelope, else None (= the report)."""
    head = body[:400].lstrip().decode("utf-8", "replace")
    if "<FlexStatementResponse" not in head:
        return None
    try:
        root = ET.fromstring(body)
    except ET.ParseError:
        return None
    return {c.tag: (c.text or "").strip() for c in root}


def ibkr_error(stage, code, message):
    msg = f"IBKR {stage} failed: code {code} - {message}"
    return temp("ibkr_busy", msg) if code in RETRYABLE else perm("ibkr_refused", msg)


def bof_query_name(body):
    """Query name from the first line if it is a BOF record (quoted or plain CSV), else None."""
    first = body.split(b"\n", 1)[0].decode("utf-8", "replace").strip()
    fields = [f.strip().strip('"') for f in first.split(",")]
    return fields[2] if len(fields) > 2 and fields[0] == "BOF" else None


def retrieve(tok, qid, log, sleep=time.sleep):
    log("Step 1/2: asking IBKR to generate the saved Flex Query ...")
    r = parse_resp(get(SEND_URL, {"t": tok, "q": qid, "v": "3"}))
    if not r:
        raise temp("unexpected_response", "Unexpected SendRequest response (not a FlexStatementResponse).")
    if r.get("Status") != "Success":
        raise ibkr_error("SendRequest", r.get("ErrorCode", ""), r.get("ErrorMessage", ""))
    ref, url = r.get("ReferenceCode", ""), r.get("Url", "")
    if not ref or not url:
        raise temp("unexpected_response", "SendRequest succeeded but returned no ReferenceCode/Url.")

    log("Step 2/2: waiting for the report ...")
    for i in range(POLL_MAX):
        sleep(POLL_EVERY_S if i else 5)
        b = get(url, {"t": tok, "q": ref, "v": "3"})
        env = parse_resp(b)
        if env is None:
            return b
        code = env.get("ErrorCode", "")
        if code in RETRYABLE:
            log(f"  not ready yet (IBKR code {code}), retry {i + 1}/{POLL_MAX}")
            continue
        raise ibkr_error("GetStatement", code, env.get("ErrorMessage", ""))
    raise temp("not_ready", "Report not ready after waiting; try again later.")


def out_dir_for(role, out_dir):
    if out_dir is None:
        d = EVIDENCE_DIR if role is None else os.path.join(EVIDENCE_DIR, role)
        os.makedirs(d, mode=0o700, exist_ok=True)
        out_dir = d
    try:
        st = os.lstat(out_dir)
    except FileNotFoundError:
        raise perm("out_dir", f"Output folder {out_dir} does not exist.")
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or stat.S_IMODE(st.st_mode) & 0o077:
        raise perm("out_dir", f"Output folder {out_dir} must be a real folder owned by you with permissions 700.")
    return out_dir


def save(body, out_dir, role):
    ext = "xml" if body[:200].lstrip().startswith(b"<") else "csv"
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    name = f"ibkr-flex-{stamp}.{ext}" if role is None else f"ibkr-{role}-{stamp}.{ext}"
    path = os.path.join(out_dir, name)
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
    except FileExistsError:
        raise temp("file_exists", f"{path} already exists; try again in a second.")
    with os.fdopen(fd, "wb") as f:
        f.write(body)
        f.flush()
        os.fsync(f.fileno())
    os.chmod(path, 0o400)
    return path, ext


def run(argv, log=print, sleep=time.sleep):
    """Returns (exit_code, result dict). Never raises for expected failures."""
    role, out_dir, want_json = None, None, False
    args = list(argv)
    while args:
        a = args.pop(0)
        if a == "--role" and args:
            role = args.pop(0)
        elif a == "--out-dir" and args:
            out_dir = args.pop(0)
        elif a == "--json":
            want_json = True
        else:
            return EXIT_PERMANENT, {"ok": False, "kind": "permanent", "code": "usage",
                                    "message": "Usage: ibkr_flex_fetch.py [--role v2|control] [--out-dir DIR] [--json]"}, want_json
    if role is not None and role not in ROLES:
        return EXIT_PERMANENT, {"ok": False, "kind": "permanent", "code": "usage", "message": f"Unknown role {role!r}."}, want_json
    if out_dir is not None and role is None:
        return EXIT_PERMANENT, {"ok": False, "kind": "permanent", "code": "usage", "message": "--out-dir needs --role."}, want_json
    try:
        tok, qid = load_creds(role)
        target = out_dir_for(role, out_dir)
        requested = datetime.now(timezone.utc)
        body = retrieve(tok, qid, log, sleep)
        received = datetime.now(timezone.utc)
        if tok.encode() in body:
            if role is not None:
                raise perm("token_in_report", "The report contains the token string. Not saved.")
            log("WARNING: report body contains the token string - inspect before sharing.")
        if role is not None:
            name = bof_query_name(body)
            if name != ROLES[role][1]:
                raise perm("wrong_report",
                           f"The report is not a '{ROLES[role][1]}' report (its first record names "
                           f"{'no query' if name is None else repr(name)}). Check the query id for role {role}. Not saved.")
        path, ext = save(body, target, role)
    except FetchError as e:
        return (EXIT_TEMPORARY if e.kind == "temporary" else EXIT_PERMANENT), \
            {"ok": False, "kind": e.kind, "code": e.code, "message": scrub(e.message)}, want_json
    nl = body.count(b"\n") + (0 if body.endswith(b"\n") else 1)
    return EXIT_OK, {"ok": True, "role": role, "path": path, "format": ext.upper(), "bytes": len(body), "lines": nl,
                     "sha256": hashlib.sha256(body).hexdigest(),
                     "requested_utc": requested.strftime("%Y-%m-%dT%H:%M:%SZ"),
                     "received_utc": received.strftime("%Y-%m-%dT%H:%M:%SZ")}, want_json


def main():
    want_json = "--json" in sys.argv[1:]
    log = (lambda m: print(m, file=sys.stderr)) if want_json else print
    code, res, want_json = run(sys.argv[1:], log=log)
    if not res["ok"]:
        print(f"ERROR ({res['kind']}): {res['message']}", file=sys.stderr)
    else:
        log("OK")
        for k in ("path", "format", "bytes", "lines", "sha256", "role", "requested_utc", "received_utc"):
            if res.get(k) is not None:
                log(f"  {k:<14}: {res[k]}")
    if want_json:
        print(json.dumps(res, sort_keys=True))
    sys.exit(code)


if __name__ == "__main__":
    main()
