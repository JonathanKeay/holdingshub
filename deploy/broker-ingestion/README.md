# Broker ingestion and IBKR automation: production deployment kit

Prepared on DEV on 23-12-2026 for the deployment plan accepted on 22-12-2026
(`docs/BROKER-INGESTION-DESIGN.md` §17). **Nothing here has been run against production.**

Rules for every production step:
- Each step needs the owner's explicit approval.
- The owner runs every production command; DEV has no production access.
- Every script either is read-only or is atomic: it stops with nothing changed on any failure.

| File | What it is | Writes? |
|---|---|---|
| `prod-check.sql` | Read-only facts about production: history, objects, data checksums, new rows | No (one SELECT) |
| `migrations/apply-<version>.sql` | The six ingestion migrations, one atomic script each | Yes (production schema) |
| `migrations/gen_apply.py`, `cli-statements.json`, `SHA256SUMS` | How the apply scripts are generated, and their checksums | No |
| `rehearsal/stack.sh` | Separate rehearsal Supabase stack on DEV (ports 554xx), restore and migrate | DEV rehearsal stack only |
| `rollback/changes-since.sql` | Read-only list of everything changed since a backup, before any restore | No (one SELECT) |

All SQL meant for production is pure ASCII. The Supabase dashboard SQL editor once altered
pasted non-ASCII text (25-09-2026). The migration statements are therefore embedded as
base64, together with an md5 check.

## Phase 0: facts (read-only; the owner runs, then copies the results to DEV)

1. **Read-only check.** In the Supabase dashboard SQL editor, paste and run
   `prod-check.sql`, then download the result as CSV. It shows:
   - the migration history;
   - which ingestion objects exist;
   - per-portfolio counts and checksums;
   - every transaction created since 26-09-2026;
   - the IBKR rows dated after 25-09-2026;
   - the rows still in the pre-C15 zero shape;
   - the `mirror_settle_to_cash` check;
   - the assets and function checksums.

   It shows no secrets, e-mail addresses, notes or full account numbers.
2. **Host facts.** On the production host, run:
   - `git -C /opt/holdingshub --no-optional-locks log -1 --format='%h %cd'`
   - `git -C /opt/holdingshub --no-optional-locks status --short | head`
   - `systemctl status holdingshub-prod holdingshub-prices --no-pager | head -20`
   - `command -v python3 pg_dump; pg_dump --version`
3. **Copy to DEV** under `~/holdingshub-evidence/prod-deploy/` (protected store; never
   committed).

On DEV, the results are compared with what is expected. The DEV backup of 16-12-2026 is the
right comparison base: DEV and production were aligned on 25-09-2026, and DEV received no
transactions between then and 16-12-2026.

| Check | Expected if production is unchanged since 25-09 |
|---|---|
| History | 13 rows (12 + C18), including `20260914100025` |
| Section 15, "created before 2026-09-26" | 1,792 rows, content md5 `9fa22221e4f445bf8beebbb5b661ead3` |
| Per-portfolio content md5 (section 5/6) | As in the 16-12 backup. The content checksum leaves out ids, created_at and source_key, and names assets by ticker, because production's IBKR ids differ from DEV's. |
| Section 9 | 88 + 45 FXM, 1 SPL, 8 TIN (the 142 rows DEV corrected on 17-12) |
| Section 10 | 0 |

Anything different, such as new IBKR rows from the Power Query or the T212 October–November
rows, is analysed before anything else is prepared. **IBKR rows already in production are
adopted (given their source keys), never inserted again.**

## Phase 1: production backup (the owner)

Take it immediately before the change window as well (Phase 3, step 2).

```
# On a machine with pg_dump at least the server's major version (prod-check section 1).
# Connection string: Supabase dashboard > Connect > Session pooler; the password is typed when asked.
pg_dump "postgresql://postgres.<project-ref>@<pooler-host>:5432/postgres" \
  --format=custom --schema=public --schema=auth --schema=supabase_migrations \
  --file=prod-$(date -u +%Y%m%dT%H%M%SZ).dump
sha256sum prod-*.dump
pg_restore --list prod-*.dump | grep -c "TABLE DATA"
```

Copy the file to DEV's `~/holdingshub-evidence/backups/` by your usual method, then check
that the sha256 is the same on DEV. The file holds all production data, so never commit it
or copy it anywhere else.

## Phase 2: rehearsal on DEV (Claude, with the backup)

The rehearsal runs on a separate stack. DEV's own database, which the DEV schedule uses, is
never involved.

```
deploy/broker-ingestion/rehearsal/stack.sh init           # once: ~/holdingshub-rehearsal (ports 554xx; db, API and auth only)
deploy/broker-ingestion/rehearsal/stack.sh start
deploy/broker-ingestion/rehearsal/stack.sh restore ~/holdingshub-evidence/backups/prod-<time>.dump
```

1. **Faithful copy.** `prod-check.sql` on the rehearsal stack must equal the production CSV in
   every section except the time of the check.
2. **Migrations.** Run `migrations/apply-*.sql` in order, each sent as one piece of text like
   the dashboard does. Each script ends showing its history row with the md5 listed in its
   header.

   After the sixth, the schema must equal DEV's. Compare tables, columns, constraints,
   indexes, functions, grants, row-level security and triggers. The transactions must be
   byte-identical to before.
3. **Data preparation.** Write production's own guarded scripts from the Phase 0 facts and
   rehearse them here: apply, then roll back, then apply again. The candidates are what DEV
   needed:
   - the pre-C15 zero correction (needs its own approval: an exception to immutability);
   - `broker_account_ref` for the two IBKR portfolios;
   - `ingest_baseline` (25-09-2026);
   - adoption of the existing IBKR rows;
   - the EL and SNDK assets.

   Production's IBKR transaction ids differ from DEV's, so DEV's scripts are never reused
   as they are.
4. **New code against the copy.** Run a worktree of the deployment commit with a
   `.env.local` pointing at `http://127.0.0.1:55421`. Then check:
   - the Import page;
   - an adoption dry run;
   - a preview of the catch-up IBKR report;
   - the projected reconciliation (`IBKR_RECONCILIATION_START` holds only if production's
     IBKR data equals DEV's at 16-12-2026);
   - one automation run in observe mode.
5. **Old code against the new schema.** Run production's current commit against the
   migrated copy: list, add, edit and delete a transaction.

   This decides whether rolling back the code alone is a safe fallback. It was checked at
   database level on the DEV stand-in on 23-12: a plain insert, edit and delete all work,
   and the new triggers don't interfere.
6. **The rollback query.** Run `rollback/changes-since.sql` on production-like data and on the
   restored backup, and confirm the comparison behaves as described.

Tested on 23-12-2026 with the DEV backup of 16-12-2026 as a stand-in:
- Restore: no unexpected errors (only the Supabase platform default-privilege statements,
  which cannot be restored).
- `supabase migration up` and the six apply scripts give the same result: schema identical
  to DEV's, and history rows identical to the CLI's.
- Every apply script refuses, with nothing changed, when it is:
  - out of order;
  - run twice;
  - damaged;
  - hit by a mid-way failure.

  Windows line endings are harmless.
- The old-code database check passed.

## Phase 3: production change window (the owner runs; Claude guides each step)

1. Announce the window. Stop the app and the price streamer
   (`sudo systemctl stop holdingshub-prod holdingshub-prices`), so nothing changes during it.
2. Take a fresh backup (Phase 1). Re-run `prod-check.sql`; it must equal the Phase 0
   results, apart from anything explained.
3. Run the six `migrations/apply-*.sql` scripts in order in the SQL editor. Check each
   result line against its header before running the next.
4. Re-run `prod-check.sql`; history, objects and functions must equal the rehearsal's
   post-migration results.
5. Run the rehearsed data-preparation scripts, one approval each.
6. **Code.**
   - `git fetch`, then `git checkout` the deployment commit.
   - `npm run build` with the production env. No `npm ci`: `package.json` and the lock file
     are unchanged since bca5119.
   - Keep a copy of the previous `.next` for rollback.
   - `sudo systemctl start holdingshub-prod holdingshub-prices`.
   - Smoke check: log in, Import page, manual import preview.
7. **Automation configuration** on the production host only (owner-only files; never copied
   from DEV by a script):
   - `~/.config/holdingshub-prod/ibkr-automation.json`, containing:
     - `"environment": "PROD"`;
     - `envFile`;
     - `expectedDbHost` (`<project-ref>.supabase.co`);
     - `stateDir`, `fetchDir`;
     - `ownerUserId`, the two IBKR `portfolios`;
     - `"autoConfirm": true`, `"holdNewRows": true`, `"dailySuccess": true`.
   - The env file (600) holds `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` and
     `HOLDINGSHUB_REPORT_STORE`.
   - Credentials are set by running the scripts with
     `HOLDINGSHUB_CONFIG_DIR=$HOME/.config/holdingshub-prod`:
     - `tools/broker-retrieval/set-ibkr-flex-credentials.sh` (Flex token and query ids,
       including `IBKR_FLEX_TOKEN_EXPIRES`);
     - `tools/notify/set-pushover-credentials.sh`.

   See `tools/ibkr-automation/README.md`, "Production mode".
8. `tools/ibkr-automation/systemd/install.sh --prod`. It installs the units with the
   production settings folder and "(PROD)" labels, and enables no timer.
9. **Observe run, then one supervised attempt.**
   - `HOLDINGSHUB_CONFIG_DIR=~/.config/holdingshub-prod npx tsx tools/ibkr-automation/observe.ts`;
     the database fingerprint must be unchanged.
   - Then one `run.ts --auto` attempt. The first insertion is held; review it, release it
     (`--release-hold`) and verify it.
10. **Single scheduler.** On DEV:
    - `systemctl --user disable --now holdingshub-ibkr-auto.timer holdingshub-ibkr-health.timer`;
    - remove `autoConfirm` from `~/.config/holdingshub-dev/ibkr-automation.json`;
    - confirm no DEV job is running (no active `holdingshub-ibkr-*` unit, job lock free).

    Only then enable the production timers:
    - `loginctl enable-linger` if not already set;
    - `systemctl --user enable --now holdingshub-ibkr-auto.timer holdingshub-ibkr-health.timer`.

    Watch the first scheduled runs. Messages are titled "HoldingsHub PROD".
11. Remove `holdNewRows` after the first production insertion has been released and verified.
    Daily success messages stay on until the owner approves switching them off.

## Rollback (least disruptive first; never discard data silently)

1. **Stop automation** (always first, no data change). On production, run
   `systemctl --user disable --now holdingshub-ibkr-auto.timer holdingshub-ibkr-health.timer`.
   Manual import keeps working.
2. **Code only.**
   - Check out the previous production commit (from Phase 0) and restore the saved `.next`
     (or rebuild).
   - `sudo systemctl restart holdingshub-prod holdingshub-prices`.

   The new schema stays; whether the old code works with it is confirmed in Phase 2, step 5.
   Inserts, edits and deletes are already shown to work at database level.
3. **Targeted repair.** If specific rows are wrong (for example from one import run),
   prepare a guarded, rehearsed script for exactly those rows. Automatic and native imports
   are traceable by `import_runs` and `source_key`.
4. **Database restore** (last resort). It needs every one of these, in order:
   - a closed window (app, streamer and timers stopped);
   - `rollback/changes-since.sql` run on production with the backup's time, its CSV kept as
     the export, and compared with the same query on the restored backup on DEV, so that
     every transaction created, edited or deleted since the backup is known;
   - **the owner's decision.**

   The restore itself is either the Supabase dashboard's backup or point-in-time restore,
   if the plan has one, or a restore of the Phase 3 backup with a procedure prepared and
   rehearsed for that situation. Afterwards, re-enter the listed changes, then verify with
   `prod-check.sql`.
