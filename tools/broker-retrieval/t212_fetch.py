#!/usr/bin/env python3
"""Trading 212 Public API (v0) - DEV feasibility retrieval of a History CSV export.

One implementation for both accounts; the account only selects which credentials file is used.
Read-only towards Trading 212: requests a CSV export (the same report as the app's
History > Export), waits for it, downloads it. Places no orders, changes no settings.

Official docs: https://docs.trading212.com/api  (POST/GET /api/v0/equity/history/exports)
Rate limits (per account): request 1 / 30s, list 1 / 60s - this script stays inside them.

Security:
  - key/secret read from ~/.config/holdingshub-dev/t212-<isa|trd>.env (must be 600, owner)
  - never on a command line, never printed, never logged
  - credentials sent only over HTTPS to live.trading212.com; NOT sent to the download link
  - report saved owner-only (400) in ~/holdingshub-evidence/reports/t212/<isa|trd>/
  - prints only metadata, never report content

Usage:  python3 -I t212_fetch.py ISA|TRD FROM_DATE TO_DATE [EXISTING_REPORT_ID]
        (dates YYYY-MM-DD, TO is inclusive; with a report id, no new export is requested -
         the already-requested report is re-checked and downloaded)
"""
import base64, hashlib, json, os, stat, sys, time, urllib.error, urllib.parse, urllib.request
from datetime import date, datetime, timedelta, timezone

BASE = "https://live.trading212.com/api/v0/equity/history/exports"
UA = "holdingshub-dev-t212-feasibility/1.0"
POLL_EVERY_S, POLL_MAX = 65, 15          # list endpoint allows 1 call / 60s; max ~16 min
_secret = []


def scrub(s):
    s = str(s)
    for v in _secret:
        if v:
            s = s.replace(v, "***")
    return s


def die(msg):
    print("ERROR: " + scrub(msg), file=sys.stderr)
    sys.exit(1)


def load_creds(acct):
    path = os.path.expanduser(f"~/.config/holdingshub-dev/t212-{acct.lower()}.env")
    try:
        st = os.stat(path)
    except FileNotFoundError:
        die(f"No credentials at {path}. Run: bash set-t212-credentials.sh {acct}")
    if st.st_uid != os.getuid() or stat.S_IMODE(st.st_mode) & 0o077:
        die(f"{path} must be owned by you with permissions 600. Refusing to use it.")
    vals = {}
    with open(path, encoding="utf-8") as f:
        for line in f:
            if "=" in line:
                k, v = line.strip().split("=", 1)
                vals[k] = v
    key, sec = vals.get("T212_API_KEY", ""), vals.get("T212_API_SECRET", "")
    if not key or not sec:
        die("Credentials file is incomplete.")
    auth = "Basic " + base64.b64encode(f"{key}:{sec}".encode()).decode()
    _secret.extend([key, sec, auth])
    return auth


def api(method, auth, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE, data=data, method=method,
                                 headers={"Authorization": auth, "User-Agent": UA, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return json.loads(r.read() or b"null")
    except urllib.error.HTTPError as e:
        hint = {401: "key/secret rejected", 403: "API key lacks the needed permission",
                429: "rate limit - wait a minute and retry", 400: "bad date range"}.get(e.code, "")
        detail = e.read()[:300].decode("utf-8", "replace")
        die(f"HTTP {e.code} {hint}: {detail}")
    except Exception as e:
        die(f"Request failed: {type(e).__name__}: {e}")


def main():
    if len(sys.argv) not in (4, 5) or sys.argv[1] not in ("ISA", "TRD"):
        sys.exit(__doc__)
    acct = sys.argv[1]
    try:
        d_from = date.fromisoformat(sys.argv[2])
        d_to = date.fromisoformat(sys.argv[3])
    except ValueError:
        die("Dates must be YYYY-MM-DD.")
    if d_to < d_from:
        die("TO date is before FROM date.")
    auth = load_creds(acct)
    t_from = f"{d_from.isoformat()}T00:00:00Z"
    t_to = f"{(d_to + timedelta(days=1)).isoformat()}T00:00:00Z"   # inclusive end date

    if len(sys.argv) == 5:
        rid = int(sys.argv[4])
        print(f"Step 1/3: re-using existing {acct} report {rid} (no new export requested)")
    else:
        print(f"Step 1/3: requesting {acct} History export {t_from} .. {t_to} ...")
        r = api("POST", auth, {"dataIncluded": {"includeDividends": True, "includeInterest": True,
                                                "includeOrders": True, "includeTransactions": True},
                               "timeFrom": t_from, "timeTo": t_to})
        rid = (r or {}).get("reportId")
        if rid is None:
            die("No reportId returned.")
        print(f"  reportId {rid}")

    print("Step 2/3: waiting for Trading 212 to build the report (checks once a minute) ...")
    link = None
    for i in range(POLL_MAX):
        time.sleep(POLL_EVERY_S)
        reports = api("GET", auth) or []
        mine = next((x for x in reports if x.get("reportId") == rid), None)
        status = (mine or {}).get("status", "not listed yet")
        if status == "Finished":
            link = mine.get("downloadLink")
            print(f"  status: Finished (report period {mine.get('timeFrom')} .. {mine.get('timeTo')})")
            break
        if status in ("Canceled", "Failed"):
            die(f"Export {status}.")
        print(f"  status: {status} ({i + 1}/{POLL_MAX})")
    if not link:
        die("Export not finished in time; it may still complete - retry later.")

    print("Step 3/3: downloading ...")
    p = urllib.parse.urlparse(link)
    if p.scheme != "https":
        die("Download link is not HTTPS; refusing.")
    # Credentials are deliberately NOT sent to the download link (it is a pre-signed file URL).
    # Retry only the file download: intermittent TLS resets to S3 were seen from this network (2026-12-16).
    body = None
    for attempt in range(1, 7):
        try:
            with urllib.request.urlopen(urllib.request.Request(link, headers={"User-Agent": UA}), timeout=120) as resp:
                body = resp.read()
            break
        except urllib.error.HTTPError as e:
            die(f"Download failed: HTTP {e.code} from {p.hostname}")
        except Exception as e:
            print(f"  download attempt {attempt}/6 failed ({type(e).__name__}); retrying in 5s")
            time.sleep(5)
    if body is None:
        die(f"Download failed repeatedly from {p.hostname}; re-run later with the report id.")

    outdir = os.path.expanduser(f"~/holdingshub-evidence/reports/t212/{acct.lower()}")
    os.makedirs(outdir, mode=0o700, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    path = os.path.join(outdir, f"t212-{acct.lower()}-{d_from}_{d_to}-{stamp}.csv")
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(body)
    os.chmod(path, 0o400)
    nl = body.count(b"\n") + (0 if body.endswith(b"\n") or not body else 1)
    print("OK")
    print(f"  saved    : {path}")
    print(f"  host     : {p.hostname}")
    print(f"  bytes    : {len(body)}")
    print(f"  lines    : {nl}")
    print(f"  sha256   : {hashlib.sha256(body).hexdigest()}")


if __name__ == "__main__":
    main()
