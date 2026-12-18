# IBKR automation — observe mode (DEV)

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
