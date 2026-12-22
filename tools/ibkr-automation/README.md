# IBKR automation — observe mode and auto mode (DEV)

Auto mode (Step 5) is described at the end. It is not scheduled and is not enabled in the
configuration.

Broker ingestion step 4, Step 3 (`docs/BROKER-INGESTION-DESIGN.md` §17). **Observe mode makes no database
change.** It retrieves (or replays) the HoldingsHub Export v2 and HoldingsHub Control reports, runs the
import's own preparation and plan and the projected reconciliation, and records what auto mode *would*
do. It never imports, never makes a binding reconciliation and never moves the reconciliation starting
point. There is no auto mode, schedule or notification yet (later steps).

```
npx tsx tools/ibkr-automation/observe.ts                                   # live: retrieve both reports, then observe
npx tsx tools/ibkr-automation/observe.ts --v2 FILE --control FILE          # replay existing files (nothing stored)
   [--config FILE] [--state-dir DIR]
```

- **Configuration** (owner-only, outside Git): `~/.config/holdingshub-dev/ibkr-automation.json` —
  `ownerUserId`, `portfolios` (`id`, `importName`; exactly the owner's IBKR-linked portfolios) and
  `stateDir` (an existing 700 folder). Database connection and report store come from `.env.local`;
  only the local DEV stack is accepted.
- **Live** retrieval uses the accepted fetcher (`tools/broker-retrieval/ibkr_flex_fetch.py --role …`),
  stores both reports in the protected report store, classifies each as *fresh* or *re-served*, and
  records the v2 report as the **latest retrieved report** for the import page's
  "Preview latest retrieved report" (preview only; importing it is the normal manual Confirm). The
  record names the configured owner; the server shows it only to that user, verified with the auth
  server; anyone else is told no retrieved report is available.
- **Replay** of existing files writes nothing to the report store and does not touch the latest
  retrieved report; the record says the reports were replayed files.
- **Writes**: one record per attempt in `<stateDir>/observe/` (read-only file) and one summary line in
  `<stateDir>/observe-log.jsonl`. No full account number is ever written.
- **Recorded**: proposed outcome (`would_import`, `would_record_nothing_new`, `would_pause`,
  `would_stop` with reasons), every gate, reconciliation date D, report SHA-256s and retrieval class,
  plan counts, full unrounded Part 2 residuals with their change since the last accepted reconciliation
  and since the previous observe run, the FX Balances quantity item, the data fingerprint before and
  after, and the complete projected reconciliation.
- **Exit codes**: 0 observe passed; 3 would pause; 4 would stop (including failed retrieval);
  2 the tool refused to run.

## Auto mode (Step 5, DEV)

```
npx tsx tools/ibkr-automation/run.ts --auto [--config FILE] [--state-dir DIR] [--final-attempt] [--dry-notify]
```

- **Enabled only deliberately**: needs `--auto` **and** `"autoConfirm": true` in the configuration file
  (absent = refused). Optional `"dailySuccess": true` sends a daily success message (supervision period).
- **One attempt at a time**: an exclusive kernel lock on `<stateDir>/job.lock`, released when the
  process ends (also on a crash). A second attempt exits with code 5.
- **Order**: preflight (finish and reconcile every automated import that has no binding
  reconciliation yet; then the skip rule) → retrieval of both reports → the observe checks → the
  in-flight run id written to `<stateDir>/auto-state.json` → the normal confirm with the database
  guard (pause and data checked under the owner lock) → the binding reconciliation of the stored data.
- **Writes**: the run records in the database (import, binding, failed attempts, job pauses); one
  record per attempt in `<stateDir>/auto/`; one line per attempt in `<stateDir>/auto-log.jsonl`; the
  status record and latest retrieved report for the import page. No full account number is written.
- **Notifications** (`tools/notify/pushover_notify.py`): owner-needed conditions at once; retryable
  failures only with `--final-attempt`; at most one message per event per UK day. `--dry-notify`
  prints instead of sending.
- **Exit codes**: 0 imported / nothing new / skipped; 3 paused; 4 stopped (including failed retrieval
  or an import awaiting recovery); 5 another attempt holds the lock; 2 refused.
- Shared helpers are in `common.ts` (moved unchanged from `observe.ts`).

