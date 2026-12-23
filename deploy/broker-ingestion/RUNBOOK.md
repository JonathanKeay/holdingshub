# Production deployment runbook: broker ingestion and IBKR automation

Prepared on 23-12-2026 from the rehearsal on the production backup of 23-12-2026 15:00 UTC.
The production values (project ref, pooler host, owner user id, portfolio ids) are in the filled-in copy in
the protected evidence store (`prod-deploy/RUNBOOK-filled.md`); Claude supplies them on the day.
The owner runs every command on CT 225. Claude guides from DEV and checks the outputs; DEV has
no production access.

**Nothing in this runbook is approved by being written down.** The owner approves the
deployment itself, and the pre-C15 correction separately.

| Value | |
|---|---|
| Production database host (`expectedDbHost`) | `<project-ref>.supabase.co` |
| Session pooler (psql, pg_dump) | `postgresql://postgres.<project-ref>@<pooler-host>:5432/postgres?sslmode=require` |
| Production owner user id | `<production-owner-user-id>` |
| IBKR portfolios | `<isa-portfolio-id>` (IBKR ISA STK), `<trd-portfolio-id>` (IBKR TRD STK) |
| Current production code | `bca5119` (rollback target) |
| Database password | 1Password, typed when asked, never saved |

## Before the day

- **No IBKR rows into production by Power Query or CSV.** The data scripts check that
  production's IBKR data is exactly as rehearsed, and refuse otherwise. Trading 212 and eToro
  imports are fine.
- **The DEV schedule keeps running** until the switch in step 13.
- **Claude names the exact deployment commit**, which is checked in step 0.

## Step 0: kit and checks, without changing anything (about 10 min; the app keeps running)

```
cd /opt/holdingshub && git --no-optional-locks fetch origin
git rev-parse --short refs/remotes/origin/legacy-baseline-2026-09-11      # must be the commit Claude names
rm -rf ~/prod-checks/kit && install -d -m 700 ~/prod-checks/kit
git archive refs/remotes/origin/legacy-baseline-2026-09-11 deploy/broker-ingestion | tar -x -C ~/prod-checks/kit
cd ~/prod-checks/kit/deploy/broker-ingestion && (cd migrations && sha256sum -c SHA256SUMS)
```

The two data scripts are **not in Git**: they hold production row ids and checksums. They are
copied from DEV's protected store through PVE-Home, the same way as the backup:
`~/holdingshub-evidence/prod-deploy/prod-data/` on DEV goes to `~/prod-checks/prod-data/` on
CT 225, mode 700 folder and 600 files. Then:

```
cd ~/prod-checks/prod-data && sha256sum -c SHA256SUMS && grep -c . SHA256SUMS
```

Claude gives the three expected checksums on the day; the result must be `3`. Every file must
show `OK`. `git fetch` only updates production's copy of the remote branch; the
running code doesn't change.

## Step 1: close the window and back up (about 5 min)

```
sudo systemctl stop holdingshub-prod holdingshub-prices
cd ~/prod-checks && umask 077 && F=prod-$(date -u +%Y%m%dT%H%M%SZ).dump && pg_dump "<session pooler>" --format=custom --schema=public --schema=auth --schema=supabase_migrations --file="$F" && sha256sum "$F" | tee "$F.sha256" && pg_restore --list "$F" | grep -c "TABLE DATA"
```

Expect a file of about 1.5 MB and 38 TABLE DATA entries. Write down the UTC time in the file
name: it's the "since" time for any rollback.

## Step 2: confirm IBKR is as rehearsed (read-only, about 3 min)

```
cd ~/prod-checks && psql "<session pooler>" -X -q --csv -v ON_ERROR_STOP=1 --single-transaction -c "set transaction read only" -f kit/deploy/broker-ingestion/prod-check.sql -o prod-check-pre.csv
diff <(grep -E '^(2|3|9|10),|IBKR' prod-check-20261223T145925Z.csv) <(grep -E '^(2|3|9|10),|IBKR' prod-check-pre.csv) && echo "IBKR UNCHANGED"
```

Expect `IBKR UNCHANGED`. **Anything else: stop**, restart the services, and send Claude the
output. The rehearsal is repeated on a fresh backup before trying again.

## Step 3: the six migrations and the data preparation (about 10 min)

Open one database session (the password is asked once) and stay in the kit folder:

```
cd ~/prod-checks/kit/deploy/broker-ingestion && psql "<session pooler>" -X
\set ON_ERROR_STOP on
```

Run each line below in turn and check its result before the next. Every script is atomic: an
error means nothing changed, so stop and send Claude the message.

| Run | The last row of the table it shows must be |
|---|---|
| `\i migrations/apply-20261217090000.sql` | `20261217090000 \| broker_ingestion_foundation \| 19 \| 3f0dfc24046eba8cbb80e91dac3a0795` |
| `\i migrations/apply-20261218090000.sql` | `20261218090000 \| ingest_commit_run_binding \| 4 \| e0e1411b3c2ab486148e7bd1e56a2898` |
| `\i migrations/apply-20261219090000.sql` | `20261219090000 \| ingest_commit_broker_id_recheck \| 4 \| 4b0dae63231e698104d5e3682780ef8f` |
| `\i migrations/apply-20261220090000.sql` | `20261220090000 \| ingest_commit_adoption_full_row_check \| 3 \| e0f9b035752ded78781a25e8f463fd54` |
| `\i migrations/apply-20261221090000.sql` | `20261221090000 \| automation_decisions \| 22 \| 778c35377ed2877c2a280d0484737f1d` |
| `\i migrations/apply-20261222090000.sql` | `20261222090000 \| automation_commit_guard \| 11 \| 5779033303b4bfe0b1ca166301d2feb9` |
| `\i ~/prod-checks/prod-data/1-pre-c15-correction.sql` (**separate approval**) | `fx_blank 144 \| remaining_zero_shape 0 \| transactions 1875`. The total is higher if Trading 212 or eToro rows were added since 23-12. |
| `\i ~/prod-checks/prod-data/2-portfolio-setup.sql` | two rows: `IBKR ISA STK \| IBKR:U...868 \| 2026-09-25` and `IBKR TRD STK \| IBKR:U...190 \| 2026-09-25` |

Then `\q`.

## Step 4: new code (about 5 min)

```
cd /opt/holdingshub && install -d -m 700 ~/holdingshub-rollback && cp -a .next ~/holdingshub-rollback/next-bca5119-$(date -u +%Y%m%dT%H%M%SZ)
git checkout --detach refs/remotes/origin/legacy-baseline-2026-09-11 && git log -1 --format='%h %s'
(set -a; . /etc/holdingshub/holdingshub-prod.env; set +a; npm run build) 2>&1 | tail -5
```

There's no `npm ci`: `package.json` and the lock file are unchanged since `bca5119`.

## Step 5: report store, then reopen (about 5 min)

```
install -d -m 700 ~/holdingshub-report-store
echo "HOLDINGSHUB_REPORT_STORE=$HOME/holdingshub-report-store" | sudo tee -a /etc/holdingshub/holdingshub-prod.env >/dev/null
sudo systemctl start holdingshub-prod holdingshub-prices
sleep 10; curl -s -o /dev/null -w 'app %{http_code}\n' http://127.0.0.1:3000/api/health; curl -s http://127.0.0.1:3000/api/prices/health; echo
```

Then log in and check that the portfolio overview loads with its figures. **The window is open
again from here.**

## Step 6: automation settings on production (about 15 min; owner-only files, nothing printed)

```
install -d -m 700 ~/.config/holdingshub-prod ~/holdingshub-automation ~/holdingshub-automation/ibkr ~/holdingshub-automation/ibkr-fetch ~/holdingshub-automation/ibkr-fetch/v2 ~/holdingshub-automation/ibkr-fetch/control
E=~/.config/holdingshub-prod/automation.env; install -m 600 /dev/null $E
sudo grep -E '^(SUPABASE_URL|SUPABASE_SERVICE_ROLE_KEY)=' /etc/holdingshub/holdingshub-prod.env >> $E; echo "HOLDINGSHUB_REPORT_STORE=$HOME/holdingshub-report-store" >> $E
sed -E 's/=.*/=.../' $E                       # expect the three names only
```

Then create the configuration, owner-only, with `install -m 600 /dev/null ~/.config/holdingshub-prod/ibkr-automation.json && nano ~/.config/holdingshub-prod/ibkr-automation.json`, containing:

```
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
```

Credentials are typed when asked: the same IBKR Flex token and query ids, and the same Pushover
keys, as DEV.

```
cd /opt/holdingshub && HOLDINGSHUB_CONFIG_DIR=$HOME/.config/holdingshub-prod bash tools/broker-retrieval/set-ibkr-flex-credentials.sh
HOLDINGSHUB_CONFIG_DIR=$HOME/.config/holdingshub-prod bash tools/notify/set-pushover-credentials.sh
```

## Step 7: retrieve the catch-up report (observe; no database change; about 3 min)

```
cd /opt/holdingshub && HOLDINGSHUB_CONFIG_DIR=$HOME/.config/holdingshub-prod node_modules/.bin/tsx tools/ibkr-automation/observe.ts
```

Expect the outcome `would_stop`: `needs_assets` (SNDK), or adoptions not allowed for automation.
This is correct. The catch-up needs the owner, because automation never adopts. The report is
now the Import page's "latest retrieved report".

## Step 8: catch-up import on the Import page (about 10 min)

1. Open Import, IBKR, then **Preview latest retrieved report**.
2. When asked for new assets, confirm **SNDK** with currency **USD** (and any other new ticker,
   which Claude checks first).
3. Preview again and check:
   - **review 0**, no holds or hard stops;
   - **adopt** about 141;
   - **new** at least 39 (more if IBKR has new activity after 22-12);
   - **deferred**: only IBKR's not-yet-final FX rows.
4. Press **Confirm**. The result must be **complete**.

Send Claude the preview counts and the result before going on.

## Step 9: confirm automation is consistent (about 5 min)

```
cd /opt/holdingshub && HOLDINGSHUB_CONFIG_DIR=$HOME/.config/holdingshub-prod node_modules/.bin/tsx tools/ibkr-automation/observe.ts
HOLDINGSHUB_CONFIG_DIR=$HOME/.config/holdingshub-prod node_modules/.bin/tsx tools/ibkr-automation/run.ts --auto --dry-notify
```

- **Observe:** expect `projected_reconciliation: OK` and `would_record_nothing_new`. If IBKR
  has rows newer than the catch-up report, expect `would_import` with the first-insertion hold.
- **The attempt:** expect "nothing new" with a binding reconciliation, or a held first insertion
  that is reviewed and released as on DEV (`--release-hold`).

## Step 10: post-deployment check (read-only)

```
cd ~/prod-checks && psql "<session pooler>" -X -q --csv -v ON_ERROR_STOP=1 --single-transaction -c "set transaction read only" -f kit/deploy/broker-ingestion/prod-check.sql -o prod-check-post.csv
```

Copy `prod-check-post.csv` and the step 1 backup to DEV. Claude compares them with the
rehearsal (`rehearsal/end-to-end.sh` evidence).

## Step 11: one scheduler only (about 10 min)

1. **On DEV** (Claude can do this with the owner's go-ahead):
   - `systemctl --user disable --now holdingshub-ibkr-auto.timer holdingshub-ibkr-health.timer`;
   - remove `autoConfirm` from `~/.config/holdingshub-dev/ibkr-automation.json`;
   - check that no `holdingshub-ibkr-*` unit is active and the job lock is free.
2. **On production:**

   ```
   cd /opt/holdingshub && bash tools/ibkr-automation/systemd/install.sh --prod
   sudo loginctl enable-linger jonathan
   systemctl --user enable --now holdingshub-ibkr-auto.timer holdingshub-ibkr-health.timer
   systemctl --user list-timers 'holdingshub-ibkr-*' --no-pager
   ```

   Expect 13:00, 16:00 and 20:00 attempts and the 21:00 health check. Messages are titled
   "HoldingsHub PROD".

## Step 12: supervision

- **The first automatic insertion** is held: review it, release it, then remove `holdNewRows`.
- **Daily success messages** stay on until the owner approves switching them off.
- **The production backups** stay in `~/prod-checks` until the owner decides.

## Rollback (least disruptive first; never discard data silently)

1. **Stop automation:**
   `systemctl --user disable --now holdingshub-ibkr-auto.timer holdingshub-ibkr-health.timer`.
2. **Code only.** Run `git checkout --detach bca5119`, restore the saved `.next` (or
   `npm run build`), then `sudo systemctl restart holdingshub-prod holdingshub-prices`.
   - Rehearsed: production's current code reads the migrated database with identical figures
     for all seven portfolios.
   - Adding, editing and deleting transactions works.
   - The extra report-store line in the env file is harmless to the old code.
3. **Before the import (steps 3–5 only):** `~/prod-checks/prod-data/1-pre-c15-reverse.sql` (delivered with the others) restores the 142
   rows exactly. Rehearsed: every row came back byte-identical.
4. **Targeted repair** of specific rows: a guarded script prepared and rehearsed for exactly
   those rows. Imports are traceable by run and source key.
5. **Database restore**, last resort:
   - in a closed window;
   - run `rollback/changes-since.sql` with the step 1 time, keeping the CSV as the export, and
     compare it with the same query on the backup restored on DEV;
   - **the owner decides;**
   - restore, re-enter the listed changes, then run `prod-check.sql`.
