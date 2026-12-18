# Broker report retrieval (DEV feasibility tools)

Scripts proven in the broker API feasibility phase (14–16 Dec 2026). They download the **same reports
you would download by hand** from IBKR and Trading 212, and check them against the recovered Power
Query definitions in `importers/powerquery/`. Nothing here imports data or changes HoldingsHub.

Since ingestion step 4 (automation, Step 1, 2026-12-18) `ibkr_flex_fetch.py` also has an **automation
mode** (`--role v2|control`), to be called by the future scheduled job. Nothing runs on a schedule yet.

Python 3 standard library and bash only. Run Python with `-I`.

## What was proven
| Broker | Method | Result |
|---|---|---|
| IBKR (ISA + TRD) | Flex Web Service v3, existing combined Flex Query | API file byte-identical to the portal download; compatible with IBKR Importer v5c |
| Trading 212 ISA | Public API v0 History CSV export | API file byte-identical to the app export; compatible with T212 Importer BUILD v4 |
| Trading 212 Invest (TRD) | same script, Invest key | Account mapping proven; empty years match the app; real-row check: see feasibility closeout |

## Credentials (never in Git)
Stored in `~/.config/holdingshub-dev/` (folder 700, files 600), master copies in the owner's password
manager. Enter them **in your own SSH terminal**, not through an AI assistant or a logged session:

    bash tools/broker-retrieval/set-ibkr-flex-credentials.sh        # Flex token + query id
    bash tools/broker-retrieval/set-t212-credentials.sh ISA         # API key + secret
    bash tools/broker-retrieval/set-t212-credentials.sh TRD

Input is hidden and never reaches shell history. The fetch scripts refuse a credentials file that
anyone else can read, never print or log credentials, and send them only over HTTPS to the broker.

**Minimum permissions**
- IBKR: a Flex Web Service token (it can only retrieve Flex reports). Choose a limited expiry.
- Trading 212: **History permissions only** (orders, dividends, transactions). Nothing else is needed.
  Download links are pre-signed file URLs; credentials are never sent to them.

**IBKR automation query ids** (not secret, but kept out of conversations and Git) live in a separate
owner-only file, `~/.config/holdingshub-dev/ibkr-flex-queries.env`:

    IBKR_FLEX_QUERY_V2=<id of "HoldingsHub Export v2">
    IBKR_FLEX_QUERY_CONTROL=<id of "HoldingsHub Control">
    IBKR_FLEX_TOKEN_EXPIRES=<YYYY-MM-DD, for the expiry warning>

The automation mode takes only the token from `ibkr-flex.env`; that file's query id (the original
combined query) is used only by the feasibility mode.

## Use
    python3 -I tools/broker-retrieval/ibkr_flex_fetch.py                     # original query (feasibility)
    python3 -I tools/broker-retrieval/ibkr_flex_fetch.py --role v2|control [--out-dir DIR] [--json]
    python3 -I tools/broker-retrieval/t212_fetch.py ISA|TRD FROM TO [REPORT_ID]   # dates YYYY-MM-DD, TO inclusive
    python3 -I tools/broker-retrieval/ibkr_flex_structure.py <report.csv> [<manual.csv>]
    python3 -I tools/broker-retrieval/t212_structure.py <report.csv> [<manual.csv>]

Reports are saved read-only under `~/holdingshub-evidence/reports/` (outside Git). The structure
checkers print structure only (sections, columns, counts, date ranges), never amounts, symbols,
IDs or account aliases. With a second file they compare the retrieved and manual reports.

**IBKR automation mode** (`--role`):
- The report must begin with a BOF record naming the expected query ("HoldingsHub Export v2" or
  "HoldingsHub Control"); otherwise nothing is saved (catches swapped or wrong query ids).
- A report containing the token is refused, not saved.
- `--out-dir` must be an existing owner-only (700) real folder; default
  `~/holdingshub-evidence/reports/ibkr-flex/<role>/`. Files are created exclusively and made read-only.
- `--json`: the last stdout line is one JSON object (path, sha256, bytes, lines, request and receipt
  times in UTC; or kind, code and message on failure). Progress goes to stderr.
- Exit codes: `0` saved; `75` temporary (network, timeout, HTTP 5xx/429, IBKR busy or still generating):
  retry later; `2` permanent (configuration, token or query rejected, wrong report): a person must act.
  The feasibility mode uses the same codes (previously any failure was `1`).

## Account-mapping safeguards (both brokers caught us out once)
1. **IBKR returns only the accounts saved with the Flex Query.** The portal lets you pick accounts at
   run time; the Web Service cannot. Save the query with *both* accounts selected, then confirm the
   checker shows both the ISA and TRD account roles.
2. **A Trading 212 key reads the account that was active in the app when the key was created.**
   Switch to the right account (Stocks ISA / Invest) *before* generating its key.
3. **Before trusting a T212 key, confirm it reads its own account:** the ISA and TRD keys must see
   different export lists, and a new key's first report must not be identical to the other account's.
   Two empty files are not proof of mapping.
4. Each key's export list should contain only reports you requested. Unexpected entries suggest
   another application still holds a key: revoke old keys.
5. Never relabel or "fix" a retrieved file by hand; quarantine a mislabelled one with a note.

## Operational notes
- T212 rate limits are per account: request 1 per 30 s, list 1 per 60 s. A retrieval takes 1–3 min.
  If a download fails, re-run with the report id instead of requesting a new export.
- IBKR: at most 1 request per second and 10 per minute per token. Code 1019 means "still generating".
- The T212 download retries up to 6 times because of a known intermittent network fault on the DEV
  host (tracked separately as an infrastructure issue). Not a fix for unattended use.

## Tests
Synthetic data only, no network, no real credentials:

    BRT_TEST_DIR=<empty scratch folder> python3 -I -B tools/broker-retrieval/tests/run_tests.py

Includes drift guards: the checkers' column and action lists must match the `.m` files in
`importers/powerquery/`. If a Power Query definition changes, update the checker with it.
