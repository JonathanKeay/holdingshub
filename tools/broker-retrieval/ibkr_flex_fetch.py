#!/usr/bin/env python3
"""IBKR Flex Web Service (v3) - DEV feasibility retrieval of the EXISTING saved Flex Query.

Read-only towards IBKR: runs the saved query exactly as configured in the portal
(period, sections, columns, format). Changes nothing at IBKR, in HoldingsHub or in any DB.

Security:
  - token/query id read from ~/.config/holdingshub-dev/ibkr-flex.env (must be 600, owner)
  - token never placed on a command line, never printed, never logged
  - token only ever sent over HTTPS to *.interactivebrokers.com
  - report saved owner-only (600) in ~/holdingshub-evidence/reports/ibkr-flex/
  - prints only metadata (path, size, sha256, line count), never report content

Usage:  python3 -I ibkr_flex_fetch.py
"""
import hashlib, os, stat, sys, time, urllib.error, urllib.parse, urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone

CRED = os.path.expanduser("~/.config/holdingshub-dev/ibkr-flex.env")
OUTDIR = os.path.expanduser("~/holdingshub-evidence/reports/ibkr-flex")
SEND_URL = "https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService/SendRequest"
UA = "holdingshub-dev-flex-feasibility/1.0"
POLL_EVERY_S, POLL_MAX = 15, 20          # max ~5 min; well inside IBKR rate limits
RETRYABLE = {"1001", "1004", "1005", "1006", "1007", "1008", "1009", "1018", "1019", "1021"}

_secret = []


def scrub(s):
    s = str(s)
    for v in _secret:
        if v:
            s = s.replace(v, "***")
    return s


def die(msg, code=1):
    print("ERROR: " + scrub(msg), file=sys.stderr)
    sys.exit(code)


def load_creds():
    try:
        st = os.stat(CRED)
    except FileNotFoundError:
        die(f"No credentials file at {CRED}. Run set-ibkr-flex-credentials.sh first.")
    if st.st_uid != os.getuid() or stat.S_IMODE(st.st_mode) & 0o077:
        die(f"{CRED} must be owned by you with permissions 600. Refusing to use it.")
    vals = {}
    with open(CRED, encoding="utf-8") as f:
        for line in f:
            if "=" in line:
                k, v = line.strip().split("=", 1)
                vals[k] = v
    tok, qid = vals.get("IBKR_FLEX_TOKEN", ""), vals.get("IBKR_FLEX_QUERY_ID", "")
    if not tok or not qid:
        die("Credentials file is incomplete.")
    _secret.append(tok)
    return tok, qid


def safe_ibkr_url(url):
    p = urllib.parse.urlparse(url)
    host = (p.hostname or "").lower()
    return p.scheme == "https" and (host == "interactivebrokers.com" or host.endswith(".interactivebrokers.com"))


def get(url, params):
    if not safe_ibkr_url(url):
        die("Refusing to send token to a non-IBKR/non-HTTPS URL.")
    full = url + "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(full, headers={"User-Agent": UA})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.read()
    except urllib.error.HTTPError as e:
        die(f"HTTP {e.code} from {urllib.parse.urlparse(url).hostname}")
    except Exception as e:  # network, TLS, timeout
        die(f"Request failed: {type(e).__name__}: {e}")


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


def main():
    tok, qid = load_creds()

    print("Step 1/2: asking IBKR to generate the saved Flex Query ...")
    r = parse_resp(get(SEND_URL, {"t": tok, "q": qid, "v": "3"}))
    if not r:
        die("Unexpected SendRequest response (not a FlexStatementResponse).")
    if r.get("Status") != "Success":
        die(f"IBKR refused: code {r.get('ErrorCode')} - {r.get('ErrorMessage')}")
    ref, url = r.get("ReferenceCode", ""), r.get("Url", "")
    if not ref or not url:
        die("SendRequest succeeded but returned no ReferenceCode/Url.")

    print("Step 2/2: waiting for the report ...")
    body = None
    for i in range(POLL_MAX):
        time.sleep(POLL_EVERY_S if i else 5)
        b = get(url, {"t": tok, "q": ref, "v": "3"})
        env = parse_resp(b)
        if env is None:
            body = b
            break
        code = env.get("ErrorCode", "")
        if code in RETRYABLE:
            print(f"  not ready yet (IBKR code {code}), retry {i + 1}/{POLL_MAX}")
            continue
        die(f"IBKR GetStatement failed: code {code} - {env.get('ErrorMessage')}")
    if body is None:
        die("Report not ready after waiting; try again later.")

    start = body[:200].lstrip()
    ext = "xml" if start.startswith(b"<") else "csv"
    os.makedirs(OUTDIR, mode=0o700, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    path = os.path.join(OUTDIR, f"ibkr-flex-{stamp}.{ext}")
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(body)
    os.chmod(path, 0o400)

    if tok.encode() in body:
        print("WARNING: report body contains the token string - inspect before sharing.")
    print("OK")
    print(f"  saved   : {path}")
    print(f"  format  : {ext.upper()}")
    print(f"  bytes   : {len(body)}")
    nl = body.count(b"\n") + (0 if body.endswith(b"\n") else 1)
    print(f"  lines   : {nl}")
    print(f"  sha256  : {hashlib.sha256(body).hexdigest()}")


if __name__ == "__main__":
    main()
