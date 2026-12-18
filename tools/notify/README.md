# Automation notifications (Pushover)

Part of broker ingestion step 4 (automation, Step 1, 2026-12-18). The future scheduled job and the
systemd `OnFailure` unit call `pushover_notify.py` to tell you when something needs your attention.
Nothing runs on a schedule yet.

Python 3 standard library and bash only. Run Python with `-I`.

## Messages
Messages come **only** from the fixed catalogue in `pushover_notify.py`. The only variable parts are
the broker name (`IBKR` or `T212`), a date (`YYYY-MM-DD`) and a whole number of days, all validated.
A message can therefore never contain an amount, an account identifier or report content.

    python3 -I tools/notify/pushover_notify.py --list
    python3 -I tools/notify/pushover_notify.py EVENT [--broker IBKR|T212] [--date YYYY-MM-DD] [--days N] [--dry-run] [--json]

`--dry-run` shows the message without sending it (no credentials needed). De-duplication ("one message
per condition per day") is the job's responsibility, not this script's.

## Credentials (never in Git)
Create an application in your Pushover account, then enter its API token and your user key **in your own
SSH terminal**:

    bash tools/notify/set-pushover-credentials.sh

They are stored in `~/.config/holdingshub-dev/pushover.env` (folder 700, file 600). The script refuses a
credentials file anyone else can read, never prints the values, and sends them only over HTTPS to
`api.pushover.net`, in the request body.

## Exit codes
`0` sent (or dry run); `75` temporary failure after 3 attempts (network, HTTP 5xx/429); `2` permanent
(bad arguments, credentials, Pushover refused the request).

## Tests
Synthetic, no network, no real credentials:

    PN_TEST_DIR=<empty scratch folder> python3 -I -B tools/notify/tests/run_tests.py
