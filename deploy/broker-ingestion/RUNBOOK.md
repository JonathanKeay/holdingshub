# Production deployment runbook: broker ingestion and IBKR automation

Prepared on 23-12-2026 from the rehearsal on the production backup of 23-12-2026 15:00 UTC.
The owner runs every command on CT 225. Claude guides from DEV and checks the outputs; DEV has
no production access.

Approvals:
- Rehearsal results and kit accepted: 23-12-2026.
- Pre-C15 correction of the 142 IBKR rows approved: 23-12-2026, using exactly the rehearsed
  guarded scripts.
- Deployment window approved and **deployment COMPLETED: 26-12-2026** (window start 13:59:30 UTC), commit `5a68e13`, all six blocks OK. This runbook is as run on that day (production baseline `22e8269`; psql/pg_dump prompt for the password).

This committed copy uses placeholders: `<project-ref>`, `<pooler-host>`,
`<production-owner-user-id>`, `<isa-portfolio-id>`, `<trd-portfolio-id>`, `<deploy-commit>`.
The filled-in copy, ready to paste, is in DEV's protected evidence store
(`prod-deploy/RUNBOOK-filled.md`). Claude sends those blocks on the day.

## How it works

- **Six blocks.** Each block is pasted whole into one terminal on CT 225 and checks itself.
- **When a block works**, it ends with `BLOCK n OK`. Go straight on to the next block, unless it
  says to wait.
- **When a block fails**, it ends with `STOPPED: <reason>` and says whether anything changed.
  Send Claude the output or log it names.
- **Logs** are written to `~/prod-checks`.
- **Your checkpoints with Claude are:**
  - the Import page preview, only if it is not exactly as described;
  - after Block 5, before the scheduler switch.

| Block | When | Effect | Time |
|---|---|---|---|
| 1 Prepare | Any time before the window; the app keeps running | Verifies the kit and data, writes the automation settings. No database change. | 10 min |
| 2 Close and update the database | Window start | Stops the app, takes a verified backup, applies the 6 migrations, the correction and the setup **in one all-or-nothing transaction** | 10 min |
| 3 New code and reopen | Straight after 2 | Builds the new code, adds the report store, restarts, health checks | 5–10 min |
| 4 Catch-up | After 3 | Retrieves the IBKR report; the owner previews and confirms it on the Import page | 10 min |
| 5 Verify | After 4 | Automation checks, post-deployment check. **Then wait for Claude.** | 5 min |
| 6 Scheduler | After Claude has switched DEV off | Installs and starts the production timers | 5 min |

## Before the day: copy two items from DEV through PVE-Home

1. **The data folder.** DEV `~/holdingshub-evidence/prod-deploy/prod-data/` goes to CT 225
   `~/prod-checks/prod-data/`. It holds the three data scripts, `SHA256SUMS` and the 23-12 check
   file, and is not in Git because it holds production row ids.
2. **The automation credentials.** DEV `~/.config/holdingshub-dev/` files `ibkr-flex.env`,
   `ibkr-flex-queries.env` and `pushover.env` go to CT 225 `~/.config/holdingshub-prod/`, as the
   same three file names.
   - These are the same, proven IBKR token, query ids and Pushover keys as DEV.
   - Only one scheduler ever runs (Block 6).
   - Keep the folders 700 and the files 600. Block 1 corrects the permissions and checks the
     contents without showing them.

**Don't import IBKR rows into production with the Power Query from now on.** Trading 212 and
eToro imports are fine.

## Every terminal session: connection (once)

```
export DB='postgresql://postgres.<project-ref>@<pooler-host>:5432/postgres?sslmode=require'
unset PGPASSWORD   # psql and pg_dump ask for the password themselves (1Password)
```

The password is never stored: psql and pg_dump ask for it at each connection.

## Block 1: prepare (the app keeps running)

```
bash -s <<'BLOCK'
set -uo pipefail
stop() { echo; echo "STOPPED: $*"; echo "Nothing in the database was changed. Send Claude this output."; exit 1; }
EXPECT=<deploy-commit>
P=~/prod-checks; K=$P/kit/deploy/broker-ingestion; CFG=~/.config/holdingshub-prod
cd /opt/holdingshub && git --no-optional-locks fetch -q origin || stop "git fetch failed"
[ "$(git rev-parse refs/remotes/origin/legacy-baseline-2026-09-11)" = "$EXPECT" ] || stop "GitHub's branch is not the expected deployment commit"
[ "$(git rev-parse HEAD)" = "$(git rev-parse 22e8269^{commit})" ] || stop "production is not running 22e8269"
echo "Untracked files in /opt/holdingshub (left exactly as they are):"; git ls-files --others --exclude-standard -z | xargs -0 -r ls -ld --time-style='+%d-%m-%Y %H:%M' | awk '{print "  " $6, $7, $8}'
install -d -m 700 $P && rm -rf $P/kit && install -d -m 700 $P/kit || stop "kit folder"
git archive "$EXPECT" deploy/broker-ingestion | tar -x -C $P/kit || stop "kit extraction"
(cd $K/migrations && sha256sum -c --quiet SHA256SUMS) || stop "migration script checksums"
[ -d $P/prod-data ] || stop "copy the prod-data folder from DEV to ~/prod-checks/prod-data first"
chmod 700 $P/prod-data && chmod 600 $P/prod-data/*
(cd $P/prod-data && sha256sum -c --quiet) <<'SUMS' || stop "data file checksums"
1e05d485d312a92959b1bf0fce5e8ee591c37e3fffee10ce23d83f7bdfdd7b0b  1-pre-c15-correction.sql
0ed1acdce48ec6617de1a9fbc0061b302a85c6f0cf7f2abb0886af7001e5483d  1-pre-c15-reverse.sql
3265d7c0f5f1975ae0972fa74c68156eb24633fc9d21e60fb1a15f83600173b8  2-portfolio-setup.sql
14b22323f3a46478f8f25df174d948c0338d288e8c37287f4b4c7c2392e586e7  prod-check-20261223T145925Z.csv
SUMS
echo "Kit and data verified (commit $EXPECT)."
echo "Database password (read-only check):"
psql "$DB" -X -q --csv -v ON_ERROR_STOP=1 --single-transaction -c "set transaction read only" -f $K/prod-check.sql -o $P/prod-check-block1.csv || stop "read-only check failed (password?)"
ibkr() { grep -E '^(2|3|9|10),|IBKR' "$1"; }
diff <(ibkr $P/prod-data/prod-check-20261223T145925Z.csv) <(ibkr $P/prod-check-block1.csv) > /dev/null || stop "production's IBKR data or schema changed since 23-12 (the rehearsal must be repeated)"
echo "Production's IBKR data and schema are exactly as rehearsed."
install -d -m 700 $CFG ~/holdingshub-automation ~/holdingshub-automation/ibkr ~/holdingshub-automation/ibkr-fetch \
  ~/holdingshub-automation/ibkr-fetch/v2 ~/holdingshub-automation/ibkr-fetch/control ~/holdingshub-report-store || stop "folders"
chmod 700 $CFG
keys() { [ -f "$CFG/$1" ] && chmod 600 "$CFG/$1" && [ "$(cut -d= -f1 "$CFG/$1" | grep -v '^$' | sort | tr '\n' ' ')" = "$2" ]; }
keys ibkr-flex.env "IBKR_FLEX_QUERY_ID IBKR_FLEX_TOKEN " || stop "ibkr-flex.env missing or not as on DEV (copy it from DEV)"
keys ibkr-flex-queries.env "IBKR_FLEX_QUERY_CONTROL IBKR_FLEX_QUERY_V2 IBKR_FLEX_TOKEN_EXPIRES " || stop "ibkr-flex-queries.env missing or not as on DEV"
keys pushover.env "PUSHOVER_APP_TOKEN PUSHOVER_USER_KEY " || stop "pushover.env missing or not as on DEV"
sudo -v || stop "sudo"
E=$CFG/automation.env
install -m 600 /dev/null $E && sudo grep -E '^(SUPABASE_URL|NEXT_PUBLIC_SUPABASE_URL|SUPABASE_SERVICE_ROLE_KEY)=' /etc/holdingshub/holdingshub-prod.env >> $E \
  && echo "HOLDINGSHUB_REPORT_STORE=$HOME/holdingshub-report-store" >> $E || stop "automation env file"
grep -q '^SUPABASE_SERVICE_ROLE_KEY=' $E && grep -qE '^(NEXT_PUBLIC_)?SUPABASE_URL=https://<project-ref>\.supabase\.co/?$' $E || stop "the app's env file lacks the production URL or service key"
umask 077; cat > $CFG/ibkr-automation.json <<'JSON'
{
 "environment": "PROD",
 "envFile": "/home/jonathan/.config/holdingshub-prod/automation.env",
 "expectedDbHost": "<project-ref>.supabase.co",
 "ownerUserId": "<production-owner-user-id>",
 "portfolios": [{"id": "<isa-portfolio-id>", "importName": "IBKR ISA STK"},
                {"id": "<trd-portfolio-id>", "importName": "IBKR TRD STK"}],
 "stateDir": "/home/jonathan/holdingshub-automation/ibkr",
 "fetchDir": "/home/jonathan/holdingshub-automation/ibkr-fetch",
 "autoConfirm": true, "holdNewRows": true, "dailySuccess": true
}
JSON
python3 -c 'import json,sys; json.load(open(sys.argv[1]))' $CFG/ibkr-automation.json || stop "automation configuration"
echo; echo "BLOCK 1 OK: kit, data and production verified; automation settings written (values not shown)."
BLOCK
```

## Block 2: close and update the database (window start)

```
bash -s <<'BLOCK'
set -uo pipefail
P=~/prod-checks; K=$P/kit/deploy/broker-ingestion; T=$(date -u +%Y%m%dT%H%M%SZ); LOG=$P/window-$T.log
cd $P || exit 1; exec > >(tee -a "$LOG") 2>&1
reopen() { sudo systemctl start holdingshub-prod holdingshub-prices; }
unchanged() { reopen; echo; echo "STOPPED: $*"; echo "Nothing in the database was changed and the app has been restarted. Send Claude $LOG."; exit 1; }
stop() { echo; echo "STOPPED: $*"; echo "The app is still closed. Send Claude $LOG."; exit 1; }
sudo -v || { echo "STOPPED: sudo"; exit 1; }
echo "== Window start $T UTC (the 'since' time for any rollback). The database password is asked 3 times: backup, check, apply."
sudo systemctl stop holdingshub-prod holdingshub-prices || unchanged "could not stop the services"
umask 077
echo "Database password (1 of 3, backup):"
pg_dump "$DB" --format=custom --schema=public --schema=auth --schema=supabase_migrations --file=prod-$T.dump || unchanged "backup failed"
sha256sum prod-$T.dump | tee prod-$T.dump.sha256
L=$(pg_restore --list prod-$T.dump) || unchanged "the backup cannot be read"
[ "$(grep -c 'TABLE DATA public ' <<<"$L")" = 10 ] && grep -q 'TABLE DATA public transactions ' <<<"$L" \
  && grep -q 'TABLE DATA auth users ' <<<"$L" && grep -q 'TABLE DATA supabase_migrations schema_migrations ' <<<"$L" || unchanged "the backup is incomplete"
echo "Backup verified: prod-$T.dump"
echo "Database password (2 of 3, read-only check):"
psql "$DB" -X -q --csv -v ON_ERROR_STOP=1 --single-transaction -c "set transaction read only" -f $K/prod-check.sql -o prod-check-pre-$T.csv || unchanged "read-only check failed"
ibkr() { grep -E '^(2|3|9|10),|IBKR' "$1"; }
diff <(ibkr prod-data/prod-check-20261223T145925Z.csv) <(ibkr prod-check-pre-$T.csv) > /dev/null || unchanged "production's IBKR data or schema changed since 23-12"
echo "IBKR data and schema exactly as rehearsed. Database password (3 of 3) to apply the 6 migrations, the pre-C15 correction and the setup (one transaction):"
psql "$DB" -X -q -At -F ' | ' -v ON_ERROR_STOP=1 --single-transaction \
  -f $K/migrations/apply-20261217090000.sql -f $K/migrations/apply-20261218090000.sql -f $K/migrations/apply-20261219090000.sql \
  -f $K/migrations/apply-20261220090000.sql -f $K/migrations/apply-20261221090000.sql -f $K/migrations/apply-20261222090000.sql \
  -f prod-data/1-pre-c15-correction.sql -f prod-data/2-portfolio-setup.sql > apply-$T.out || { cat apply-$T.out; unchanged "a script refused (the whole transaction was rolled back)"; }
tail -n 9 apply-$T.out
diff <(tail -n 9 apply-$T.out | sed -E 's/^144 \| 0 \| [0-9]+$/144 | 0 | N/') - > /dev/null <<'EXPECTED' || stop "the database changes completed but their results are not as rehearsed"
20261217090000 | broker_ingestion_foundation | 19 | 3f0dfc24046eba8cbb80e91dac3a0795
20261218090000 | ingest_commit_run_binding | 4 | e0e1411b3c2ab486148e7bd1e56a2898
20261219090000 | ingest_commit_broker_id_recheck | 4 | 4b0dae63231e698104d5e3682780ef8f
20261220090000 | ingest_commit_adoption_full_row_check | 3 | e0f9b035752ded78781a25e8f463fd54
20261221090000 | automation_decisions | 22 | 778c35377ed2877c2a280d0484737f1d
20261222090000 | automation_commit_guard | 11 | 5779033303b4bfe0b1ca166301d2feb9
144 | 0 | N
IBKR ISA STK | IBKR:U...868 | 2026-09-25
IBKR TRD STK | IBKR:U...190 | 2026-09-25
EXPECTED
echo; echo "BLOCK 2 OK: backup verified, 6 migrations + pre-C15 correction (142 rows) + IBKR setup applied. Continue with Block 3 (the app is still closed)."
BLOCK
```

## Block 3: new code and reopen

```
bash -s <<'BLOCK'
set -uo pipefail
EXPECT=<deploy-commit>; ENVF=/etc/holdingshub/holdingshub-prod.env
LOG=~/prod-checks/code-$(date -u +%Y%m%dT%H%M%SZ).log; exec > >(tee -a "$LOG") 2>&1
stop() { echo; echo "STOPPED: $*"; echo "The app is still closed (the database changes are in place). Send Claude $LOG."; exit 1; }
cd /opt/holdingshub || stop "repository"
sudo -v || stop "sudo"
[ -z "$(git status --porcelain --untracked-files=no)" ] || stop "local changes in /opt/holdingshub"
B=$(cat .next/BUILD_ID) || stop "no current build"
if [ "$(git rev-parse HEAD)" = "$(git rev-parse 22e8269^{commit})" ]; then
  install -d -m 700 ~/holdingshub-rollback && cp -a .next ~/holdingshub-rollback/next-22e8269-$B || stop "rollback copy of the current build"
  echo "Rollback copy: ~/holdingshub-rollback/next-22e8269-$B"
  git checkout -q --detach "$EXPECT" || stop "checkout"
elif [ "$(git rev-parse HEAD)" = "$EXPECT" ]; then
  echo "Re-run: already on the deployment commit; the rollback copy was made on the first run."; B=
else
  stop "/opt/holdingshub is on an unexpected commit"
fi
git log -1 --format='Now on %h %s'
( set -a; . <(sudo cat $ENVF); set +a; unset PGPASSWORD DB; npm run build ) || stop "build failed"
[ "$(cat .next/BUILD_ID)" != "$B" ] || stop "the build did not produce a new build id"
install -d -m 700 ~/holdingshub-report-store || stop "report store"
sudo grep -q '^HOLDINGSHUB_REPORT_STORE=' $ENVF || echo "HOLDINGSHUB_REPORT_STORE=$HOME/holdingshub-report-store" | sudo tee -a $ENVF > /dev/null || stop "report store setting"
sudo systemctl start holdingshub-prod holdingshub-prices || stop "could not start the services"
ok=; for i in $(seq 1 30); do sleep 2; [ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health)" = 200 ] && ok=1 && break; done
[ -n "$ok" ] || stop "the app did not become healthy within a minute"
sleep 5; echo "app health 200; price streamer: $(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/prices/health)"
systemctl is-active holdingshub-prod holdingshub-prices
echo; echo "BLOCK 3 OK: commit $(git rev-parse --short HEAD), build $(cat .next/BUILD_ID). The app is open again: log in and check the portfolio overview."
BLOCK
```

## Block 4: catch-up

**Step 1: retrieve the report.** Paste this single command:

```
cd /opt/holdingshub && HOLDINGSHUB_CONFIG_DIR=$HOME/.config/holdingshub-prod node_modules/.bin/tsx tools/ibkr-automation/observe.ts 2>&1 | tee ~/prod-checks/observe-1.txt | tail -n 12
```

Expect `would_stop`, because of `needs_assets` (SNDK) or adoptions. This is correct:
automation never takes over existing rows, so the catch-up needs you. The report is now the
Import page's "latest retrieved report".

**Step 2: the Import page.** Open Import, IBKR, then **Preview latest retrieved report**.

1. **New assets:** if it asks, confirm **SNDK** with currency **USD**. If any other ticker
   appears, stop and ask Claude.
2. **Preview again** and check that everything below is true:
   - **review 0**;
   - no holds or hard stops;
   - **adopt** about 141;
   - **new** at least 39 (more only if IBKR has activity after 22-12);
   - **deferred**: only not-yet-final FX rows.
3. **If new assets were created in step 1, run step 1 again first.** The "Pre-import checks" line on the page shows the last retrieval's result, which was recorded before the asset existed. Then press **Preview latest report** again: the line must read "passed".
4. **If so, press Confirm.** The result must be **complete**.
5. **Otherwise**, don't confirm: send Claude a screenshot.

## Block 5: verify, then wait for Claude

```
bash -s <<'BLOCK'
set -uo pipefail
P=~/prod-checks; T=$(date -u +%Y%m%dT%H%M%SZ); export HOLDINGSHUB_CONFIG_DIR=$HOME/.config/holdingshub-prod
cd /opt/holdingshub || exit 1
node_modules/.bin/tsx tools/ibkr-automation/observe.ts > $P/observe-2-$T.txt 2>&1; echo "observe exit $?"
grep -E '^\s*\[|^Residual|PROPOSED OUTCOME' $P/observe-2-$T.txt
node_modules/.bin/tsx tools/ibkr-automation/run.ts --auto --dry-notify > $P/attempt-1-$T.txt 2>&1; echo "first attempt exit $?"
tail -n 8 $P/attempt-1-$T.txt
echo "Database password (post-deployment check):"
psql "$DB" -X -q --csv -v ON_ERROR_STOP=1 --single-transaction -c "set transaction read only" -f $P/kit/deploy/broker-ingestion/prod-check.sql -o $P/prod-check-post-$T.csv && echo "post-deployment check: $P/prod-check-post-$T.csv"
echo; echo "BLOCK 5 DONE. Send Claude this output and wait for Claude before Block 6."
BLOCK
```

Expected results:
- **Observe:** `projected_reconciliation: OK` and `would_record_nothing_new`. If IBKR has rows
  newer than the catch-up report, expect `would_import` instead.
- **The first attempt:** "nothing new" with a binding reconciliation, or a held first insertion
  that Claude helps you review and release.

**Claude then switches DEV off:**
- disables the DEV timers;
- removes `autoConfirm` from DEV's configuration;
- checks that no DEV job is running.

## Block 6: production scheduler (only after Claude confirms DEV is off)

```
bash -s <<'BLOCK'
set -uo pipefail
stop() { echo; echo "STOPPED: $*"; echo "Send Claude this output."; exit 1; }
cd /opt/holdingshub || exit 1
python3 - <<'PY' || stop "production automation settings"
import json, os
c = json.load(open(os.path.expanduser('~/.config/holdingshub-prod/ibkr-automation.json')))
assert c.get('environment') == 'PROD' and c.get('autoConfirm') is True and c.get('holdNewRows') is True and c.get('dailySuccess') is True, c
print('Settings: PROD, autoConfirm on, first-insertion hold on, daily success messages on')
PY
bash tools/ibkr-automation/systemd/install.sh --prod || stop "install"
systemctl --user cat holdingshub-ibkr-auto.service holdingshub-ibkr-health.service | grep -c 'HOLDINGSHUB_CONFIG_DIR=%h/.config/holdingshub-prod' | grep -qx 2 || stop "the units do not point at the production settings"
sudo loginctl enable-linger "$USER" || stop "linger"
systemctl --user enable --now holdingshub-ibkr-auto.timer holdingshub-ibkr-health.timer || stop "enable timers"
systemctl --user list-timers 'holdingshub-ibkr-*' --no-pager
echo; echo "BLOCK 6 OK: production attempts at 13:00, 16:00 and 20:00 UK, health check at 21:00; messages titled 'HoldingsHub PROD'."
BLOCK
unset DB
```

## Afterwards

- **The first automatic insertion** is held: review it with Claude, release it, then remove
  `holdNewRows`.
- **Daily success messages** stay on until you approve switching them off.
- **The backups** in `~/prod-checks` stay until you decide otherwise.

## Rollback (least disruptive first; never discard data silently)

0. **If Block 2 stops at the apply step**, nothing was changed: everything runs in one
   transaction, and the block restarts the app on its old code.
1. **Stop automation:**
   `systemctl --user disable --now holdingshub-ibkr-auto.timer holdingshub-ibkr-health.timer`.
2. **Code only.**
   - Run `git checkout --detach 22e8269` (production's code before the deployment; its app code is identical to the rehearsed bca5119, only the price streamer differs).
   - Restore the `.next` copy named in the Block 3 log (or run `npm run build` with the env).
   - Then `sudo systemctl restart holdingshub-prod holdingshub-prices`.
   - Rehearsed: production's current code reads the migrated database with identical figures
     for all seven portfolios, and adding, editing and deleting transactions works.
   - The extra report-store line in the env file is harmless to the old code.
3. **Before the catch-up confirm only:** `~/prod-checks/prod-data/1-pre-c15-reverse.sql`
   restores the 142 rows exactly. Rehearsed: every row came back byte-identical.
4. **Targeted repair** of specific rows: a guarded script prepared and rehearsed for exactly
   those rows. Imports are traceable by run and source key.
5. **Database restore**, last resort:
   - in a closed window;
   - run `rollback/changes-since.sql` with the Block 2 window-start time, keeping the CSV as the
     export, and compare it with the same query on the backup restored on DEV;
   - **the owner decides;**
   - restore, re-enter the listed changes, then run `prod-check.sql`.
