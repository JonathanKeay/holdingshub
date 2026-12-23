#!/usr/bin/env python3
"""HoldingsHub automation notifications through Pushover (broker ingestion step 4).

Messages come ONLY from the fixed catalogue below. The only variable parts are a broker
name (IBKR or T212), a date (YYYY-MM-DD) and a whole number of days, all validated. So a
message can never contain an amount, an account identifier or report content.

Usage:
  python3 -I pushover_notify.py EVENT [--broker IBKR|T212] [--date YYYY-MM-DD] [--days N] [--dry-run] [--json]
  python3 -I pushover_notify.py --list

  --dry-run  print the message that would be sent; no credentials needed, nothing sent.
  --json     the last line of stdout is one JSON object (no secrets).

Credentials: $HOLDINGSHUB_CONFIG_DIR/pushover.env (default folder ~/.config/holdingshub-dev; owner-only, 600), written by
set-pushover-credentials.sh in your own terminal. Sent only over HTTPS to api.pushover.net.

Exit codes: 0 sent (or dry run), 75 temporary failure after retries (network, HTTP 5xx/429),
2 permanent failure (bad arguments, credentials, Pushover refused the request).
"""
import json, os, re, stat, sys, time, urllib.error, urllib.parse, urllib.request

def _conf_dir():
    """Owner-only settings folder: HOLDINGSHUB_CONFIG_DIR (absolute; production sets it), else ~/.config/holdingshub-dev."""
    v = os.environ.get("HOLDINGSHUB_CONFIG_DIR")
    if v is None or v == "":
        return os.path.expanduser("~/.config/holdingshub-dev")
    return v if os.path.isabs(v) else None


_CONF = _conf_dir()
CRED = os.path.join(_CONF, "pushover.env") if _CONF else None
ENVIRONMENTS = ("DEV", "PROD")  # shown in the message title, so DEV and production messages can be told apart
API_URL = "https://api.pushover.net/1/messages.json"
TITLE = "HoldingsHub"
BROKERS = ("IBKR", "T212")
ATTEMPTS, BACKOFF_S = 3, (5, 15)
EXIT_OK, EXIT_PERMANENT, EXIT_TEMPORARY = 0, 2, 75

# event: (needs, template). needs = which of broker/date/days must be given.
CATALOGUE = {
    "test": ((), "Test message from HoldingsHub automation. No action needed."),
    "action_new_asset": (("broker",), "{broker} import is waiting: a new asset needs creating. Nothing was imported. "
                                     "Open the Import page and use 'Preview latest retrieved report'."),
    "action_review": (("broker",), "{broker} import needs your review (review items or held rows). Nothing was imported. "
                                  "Open the Import page and use 'Preview latest retrieved report'."),
    "action_transfer": (("broker",), "{broker} report contains a transfer, which is never imported automatically. "
                                    "Nothing was imported. Open the Import page and use 'Preview latest retrieved report'."),
    "retrieval_failed": (("broker",), "{broker} report could not be retrieved after today's final attempt. "
                                     "Nothing was imported. Automation will try again tomorrow."),
    "access_rejected": (("broker",), "{broker} rejected the automated request (token or query settings). "
                                    "Nothing was imported. Check the token and query, then the next attempt will retry."),
    "report_refused": (("broker",), "{broker} report was refused by the import checks. Nothing was imported. "
                                   "Open the Import page for the reason."),
    "reports_not_aligned": (("broker",), "{broker} transaction and control reports were not on the same date after "
                                        "today's final attempt. Nothing was imported."),
    "coverage_gap": (("broker",), "{broker} reports have a coverage gap. Nothing was imported. "
                                 "A manual report covering the gap is needed."),
    "reconciliation_mismatch": (("broker",), "{broker} reconciliation did not match. Automation is paused for {broker}; "
                                            "manual imports remain available. Review it on the Import page."),
    "new_reconciling_item": (("broker",), "{broker} reconciliation found a new reconciling item that needs your approval. "
                                         "Automation is paused for {broker}."),
    "held_run": (("broker",), "A {broker} import run is held for review. Imports into its portfolios are blocked until "
                             "it is resolved on the Import page."),
    "job_crashed": ((), "The HoldingsHub automation job stopped unexpectedly. Check the job log."),
    "no_success_3_days": (("broker",), "No successful {broker} reconciliation for three days. Check the Import page."),
    "weekly_health_ok": (("broker", "date"), "Weekly check: {broker} automation is healthy. Last successful "
                                             "reconciliation {date}. No open items."),
    "weekly_health_attention": (("broker", "date"), "Weekly check: {broker} automation needs attention. Last successful "
                                                    "reconciliation {date}. See the Import page."),
    "token_expiring": (("broker", "days"), "The {broker} access token expires in {days} day(s). Create a new token and "
                                           "store it with the credentials script."),
    "daily_success": (("broker", "date"), "{broker} automation completed: reconciled as at {date}."),
    # Step 5 (2026-12-22)
    "attempt_failed": (("broker",), "{broker} automated import did not complete. Nothing further was imported. "
                                   "Check the Import page."),
    "recovery_failed": (("broker",), "{broker} automated import could not be reconciled after it was saved. "
                                    "Automatic imports are stopped until this is resolved. Check the Import page."),
}

_secret = []


class NotifyError(Exception):
    def __init__(self, kind, code, message):
        super().__init__(message)
        self.kind, self.code, self.message = kind, code, message


def scrub(s):
    s = str(s)
    for v in _secret:
        if v:
            s = s.replace(v, "***")
    return s


def render(event, broker=None, date=None, days=None):
    if event not in CATALOGUE:
        raise NotifyError("permanent", "unknown_event", f"Unknown event {event!r}. Use --list.")
    needs, template = CATALOGUE[event]
    given = {"broker": broker, "date": date, "days": days}
    for k in ("broker", "date", "days"):
        if (k in needs) != (given[k] is not None):
            raise NotifyError("permanent", "bad_arguments",
                              f"Event {event} {'needs' if k in needs else 'does not take'} --{k}.")
    if broker is not None and broker not in BROKERS:
        raise NotifyError("permanent", "bad_arguments", f"Broker must be one of {', '.join(BROKERS)}.")
    if date is not None and not re.fullmatch(r"20\d\d-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])", date):
        raise NotifyError("permanent", "bad_arguments", "Date must be YYYY-MM-DD.")
    if days is not None and not (isinstance(days, int) and 0 <= days <= 400):
        raise NotifyError("permanent", "bad_arguments", "Days must be a whole number from 0 to 400.")
    return template.format(broker=broker, date=date, days=days)


def title_for(env):
    if env is None:
        return TITLE
    if env not in ENVIRONMENTS:
        raise NotifyError("permanent", "bad_arguments", f"Environment must be one of {', '.join(ENVIRONMENTS)}.")
    return f"{TITLE} {env}"


def load_creds():
    if CRED is None:
        raise NotifyError("permanent", "config_dir", "HOLDINGSHUB_CONFIG_DIR must be an absolute path.")
    try:
        st = os.stat(CRED)
    except FileNotFoundError:
        raise NotifyError("permanent", "config_missing", f"No credentials file at {CRED}. Run set-pushover-credentials.sh first.")
    if st.st_uid != os.getuid() or stat.S_IMODE(st.st_mode) & 0o077:
        raise NotifyError("permanent", "config_permissions", f"{CRED} must be owned by you with permissions 600. Refusing to use it.")
    vals = {}
    with open(CRED, encoding="utf-8") as f:
        for line in f:
            if "=" in line:
                k, v = line.strip().split("=", 1)
                vals[k.strip()] = v.strip()
    tok, user = vals.get("PUSHOVER_APP_TOKEN", ""), vals.get("PUSHOVER_USER_KEY", "")
    if not tok or not user:
        raise NotifyError("permanent", "config_incomplete", "Credentials file is incomplete.")
    _secret.extend([tok, user])
    return tok, user


def post_once(tok, user, message, title=TITLE):
    if urllib.parse.urlparse(API_URL).scheme != "https" or urllib.parse.urlparse(API_URL).hostname != "api.pushover.net":
        raise NotifyError("permanent", "unsafe_url", "Refusing to send credentials anywhere but https://api.pushover.net.")
    data = urllib.parse.urlencode({"token": tok, "user": user, "title": title, "message": message}).encode()
    req = urllib.request.Request(API_URL, data=data, headers={"User-Agent": "holdingshub-notify/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            body = json.loads(r.read().decode("utf-8", "replace") or "{}")
    except urllib.error.HTTPError as e:
        if e.code >= 500 or e.code == 429:
            raise NotifyError("temporary", "http_error", f"HTTP {e.code} from Pushover")
        raise NotifyError("permanent", "refused", f"Pushover refused the request (HTTP {e.code}).")
    except Exception as e:  # network, TLS, timeout, bad JSON
        raise NotifyError("temporary", "network", f"Request failed: {type(e).__name__}: {scrub(e)}")
    if body.get("status") != 1:
        raise NotifyError("permanent", "refused", "Pushover did not accept the message.")
    return body.get("request", "")


def send(message, sleep=time.sleep, log=print, title=TITLE):
    tok, user = load_creds()
    for i in range(ATTEMPTS):
        try:
            return post_once(tok, user, message, title)
        except NotifyError as e:
            if e.kind != "temporary" or i == ATTEMPTS - 1:
                raise
            log(f"  temporary failure ({e.code}), retry {i + 1}/{ATTEMPTS - 1}")
            sleep(BACKOFF_S[min(i, len(BACKOFF_S) - 1)])


def run(argv, sleep=time.sleep, log=print):
    args = list(argv)
    opts = {"broker": None, "date": None, "days": None}
    event, dry, want_json, env = None, False, False, None
    try:
        while args:
            a = args.pop(0)
            if a == "--list":
                return EXIT_OK, {"ok": True, "events": sorted(CATALOGUE)}, want_json
            if a in ("--broker", "--date", "--days") and args:
                v = args.pop(0)
                if a == "--days":
                    if not re.fullmatch(r"\d{1,3}", v):
                        raise NotifyError("permanent", "bad_arguments", "Days must be a whole number from 0 to 400.")
                    v = int(v)
                opts[a[2:]] = v
            elif a == "--env" and args:
                env = args.pop(0)
            elif a == "--dry-run":
                dry = True
            elif a == "--json":
                want_json = True
            elif event is None and not a.startswith("-"):
                event = a
            else:
                raise NotifyError("permanent", "usage", "Usage: pushover_notify.py EVENT [--broker B] [--date D] [--days N] [--env DEV|PROD] [--dry-run] [--json]")
        if event is None:
            raise NotifyError("permanent", "usage", "No event given. Use --list.")
        message = render(event, **opts)
        title = title_for(env)
        if dry:
            return EXIT_OK, {"ok": True, "event": event, "sent": False, "title": title, "message": message}, want_json
        request_id = send(message, sleep=sleep, log=log, title=title)
        return EXIT_OK, {"ok": True, "event": event, "sent": True, "request": request_id}, want_json
    except NotifyError as e:
        return (EXIT_TEMPORARY if e.kind == "temporary" else EXIT_PERMANENT), \
            {"ok": False, "kind": e.kind, "code": e.code, "message": scrub(e.message)}, want_json


def main():
    want_json = "--json" in sys.argv[1:]
    log = (lambda m: print(m, file=sys.stderr)) if want_json else print
    code, res, want_json = run(sys.argv[1:], log=log)
    if not res["ok"]:
        print(f"ERROR ({res['kind']}): {res['message']}", file=sys.stderr)
    elif "events" in res:
        log("\n".join(res["events"]))
    elif res.get("sent"):
        log(f"Sent: {res['event']}")
    else:
        log(f"Dry run, not sent: {res['message']}")
    if want_json:
        print(json.dumps(res, sort_keys=True))
    sys.exit(code)


if __name__ == "__main__":
    main()
