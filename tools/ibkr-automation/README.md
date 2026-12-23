# IBKR automation — observe mode and auto mode (DEV; production mode prepared)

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
npx tsx tools/ibkr-automation/run.ts --auto [--scheduled | --final-attempt] [--dry-notify] [--config FILE] [--state-dir DIR]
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
- **Exit codes**: 0 imported / nothing new / skipped; 3 paused; 4 stopped (including failed retrieval,
  an import awaiting recovery or a hold); 5 another attempt holds the lock; 2 refused; 1 crashed.
- Shared helpers are in `common.ts` (moved unchanged from `observe.ts`).


## Schedule and supervision (Step 6, DEV)

**Schedule** (systemd *user* units in `systemd/`; `systemd/install.sh` installs them and never enables
a timer; `install.sh --uninstall` removes them):

| Unit | What it does |
|---|---|
| `holdingshub-ibkr-auto.timer` | attempts at 13:00, 16:00 and 20:00 UK time (summer time handled by systemd); a time missed while the machine was off runs **once** on return (`Persistent=true`) |
| `holdingshub-ibkr-auto.service` | `run.ts --auto --scheduled`; an attempt from 19:30 UK is the day's final attempt. Exit codes 3, 4 and 5 are normal outcomes |
| `holdingshub-ibkr-health.timer` / `.service` | daily health check at 21:00 UK |
| `holdingshub-ibkr-crash.service` | started by systemd when an attempt or the health check fails (crash or refusal): "job stopped unexpectedly", at most once per UK day |

Enabling the schedule is a separate, approved step: `loginctl enable-linger jonathan` (once, as root,
so the jobs run while nobody is logged in), then
`systemctl --user enable --now holdingshub-ibkr-auto.timer holdingshub-ibkr-health.timer`.
Only one environment may run the schedule (DEV timers off before production runs it).

**Health check** (`health.ts`; read-only towards the database; writes only `<stateDir>/health-state.json`
and `<stateDir>/health-log.jsonl`; waits for a running attempt to finish):
- Flex token expiry from `IBKR_FLEX_TOKEN_EXPIRES=YYYY-MM-DD` in `ibkr-flex-queries.env` (only that line
  is read): one warning in the 30-day band, daily from 7 days and after expiry. Blank = "needs attention"
  in the weekly message.
- "No successful reconciliation for three days" (the import page's overdue rule: business days, UK and
  US holidays excluded), once a day while it applies, in auto mode only.
- Mondays (UK): the weekly message, *healthy* only when nothing is open (auto mode, reconciled, not
  overdue, not paused, no held import, nothing awaiting reconciliation, no pending hold, token date
  recorded and not within 30 days, no crash in the last seven days).
- `--crash-notify` is the crash notifier. Test options (only with `--dry-notify`): `--today`,
  `--token-expires`; `--weekly-now` sends the weekly message on any day.

**One-time hold** (`"holdNewRows": true` in the configuration, for the first genuine automatic
insertion): an attempt that would insert new transactions imports nothing, records the exact report
and plan in `auto-state.json` and sends "action needed". Later attempts stop without retrieving
until the owner decides. To approve, open the latest retrieved report's preview on the Import page,
check the rows, and compare *SHA-256* and *Plan fingerprint* under Technical with the hold, then:

```
npx tsx tools/ibkr-automation/run.ts --auto --release-hold V2_SHA256 --plan PLAN_FINGERPRINT
```

The release uses exactly the held stored reports (no new retrieval) and imports only if the plan is
still exactly the approved one (otherwise `hold_plan_changed`, nothing imported). `--clear-hold`
discards a hold instead. Afterwards, remove `"holdNewRows"` from the configuration.

## Production mode (prepared 2026-12-23; not yet used)

The same tools run on the production host only with an explicit production configuration. DEV
behaviour is unchanged. The rules are in `environment.ts`, and they are unit-tested.

- **Settings folder.** `HOLDINGSHUB_CONFIG_DIR` (absolute) replaces `~/.config/holdingshub-dev` for:
  - the automation configuration;
  - the Flex token and query files;
  - the Pushover credentials;
  - both credential scripts.

  `install.sh --prod` sets it to `~/.config/holdingshub-prod` in the units. A relative value is refused.
- **Configuration** (`~/.config/holdingshub-prod/ibkr-automation.json`, 600). The DEV fields are
  `ownerUserId`, `portfolios` (production's ids), `stateDir`, `autoConfirm`, `holdNewRows` and
  `dailySuccess`. Production adds:
  - `"environment": "PROD"`;
  - `"envFile"`: the absolute path of an owner-only (600) env file holding `SUPABASE_URL`,
    `SUPABASE_SERVICE_ROLE_KEY` and `HOLDINGSHUB_REPORT_STORE`;
  - `"expectedDbHost"`: the exact host of the production database (e.g. `<project-ref>.supabase.co`);
  - optionally `"fetchDir"`: an owner-only folder with `v2/` and `control/` subfolders, where the fetcher
    saves reports before they are stored (the default is the DEV evidence store path).
- **Refused:**
  - a URL that is not https;
  - any other host, including a similar-looking one;
  - a DEV host;
  - a missing key or report store;
  - an env file that is not owner-only;
  - production settings in a DEV configuration;
  - the repository's `.env.local` used as a production env file.

  Values are never printed.
- **Notifications** carry the environment in the title: "HoldingsHub DEV" or "HoldingsHub PROD"
  (`pushover_notify.py --env`). The catalogue messages are unchanged.
- **Units.** `install.sh --prod` installs the same units plus drop-ins (settings folder, "(PROD)" labels).
  It is refused on `holdingshub-dev`, and a DEV install is refused on `holdingshub-prod`. It never
  enables a timer. **Only one environment runs the schedule:** disable the DEV timers first.
- **Deployment** steps, checks and rollback: `deploy/broker-ingestion/README.md`.
