#!/usr/bin/env bash
# Concurrency checks for broker ingestion step 4, Step 5
# (supabase/migrations/20261222090000_automation_commit_guard.sql).
#
# LOCAL DEV DATABASE ONLY. Never run against PROD.
# Two database sessions are needed, so throwaway fixtures (two auth users,
# three portfolios, one asset, three transactions) are COMMITTED at the start
# and removed at the end (also on failure, via trap), with everything the
# scenarios add to them (rows, transfers, aliases, runs). Existing rows are
# never touched. automation_decisions is add-only, so a pause is never
# committed here: pause scenarios roll the pause back (the refusal of a
# committed pause is checked in automation-commit-guard.check.sql).
#
# Session A starts and holds its transaction open; session B starts 0.7 s
# later. "waits" = B was seen waiting for a lock and took >= 1 s.
#
# Run:  bash tests/db/automation-commit-guard-concurrency.check.sh
# Prints "AUTOMATION COMMIT GUARD CONCURRENCY CHECKS PASSED"; exits 1 on any failure.
set -uo pipefail

C=supabase_db_holdingshub
U=00000000-0000-0000-0000-00000b5c0001   # owner (automation)
V=00000000-0000-0000-0000-00000b5c0002   # another owner
X=00000000-0000-0000-0000-00000b5c00a1   # U, IBKR-linked
Y=00000000-0000-0000-0000-00000b5c00a2   # U, IBKR-linked
Z=00000000-0000-0000-0000-00000b5c00b1   # V
A=00000000-0000-0000-0000-00000b5c00f1
T1=00000000-0000-0000-0000-00000b5c00c1
T2=00000000-0000-0000-0000-00000b5c00c2
T3=00000000-0000-0000-0000-00000b5c00c3
OUT=$(mktemp -d)
FAILED=0
N=0

psql_() { docker exec -i -e PGAPPNAME="${1}" "$C" psql -U postgres -d postgres -v ON_ERROR_STOP=1 -At -q; }
q()     { docker exec "$C" psql -U postgres -d postgres -At -c "$1" </dev/null; }

cleanup() {
  q "delete from public.transfers where out_transaction_id in (select id from public.transactions where portfolio_id in ('$X','$Y','$Z'))
        or in_transaction_id in (select id from public.transactions where portfolio_id in ('$X','$Y','$Z'));
     delete from public.asset_aliases where asset_id = '$A';
     delete from public.transactions where portfolio_id in ('$X','$Y','$Z');
     delete from public.import_runs where user_id in ('$U','$V');
     delete from public.portfolios where id in ('$X','$Y','$Z');
     delete from public.assets where id = '$A';
     delete from auth.users where id in ('$U','$V');" >/dev/null
  rm -rf "$OUT"
}
trap cleanup EXIT

q "insert into auth.users (id, aud, role, email) values
     ('$U','authenticated','authenticated','s5-concurrency-1@example.invalid'),
     ('$V','authenticated','authenticated','s5-concurrency-2@example.invalid');
   insert into public.portfolios (id, name, base_currency, user_id, import_name, broker_account_ref) values
     ('$X','ZZ S5 CONC X','GBP','$U','ZZ S5 CONC X','IBKR:ZZS5CX'), ('$Y','ZZ S5 CONC Y','GBP','$U','ZZ S5 CONC Y','IBKR:ZZS5CY'),
     ('$Z','ZZ S5 CONC Z','GBP','$V',null,null);
   insert into public.assets (id, ticker, name, currency) values ('$A','ZZS5CONC','S5 concurrency asset','GBP');
   insert into public.transactions (id, portfolio_id, asset_id, type, date, quantity, price, fee, notes) values
     ('$T1','$X','$A','BUY','2026-03-01',4,1,0,'legacy'), ('$T2','$X','$A','BUY','2026-03-01',5,1,0,'legacy'),
     ('$T3','$Y','$A','BUY','2026-03-01',6,1,0,'legacy');" >/dev/null

fp()  { q "select public.ledger_fingerprint('$U', '{$X,$Y}')->>'sha256'"; }
run() { local id; id=$(q "select gen_random_uuid()"); q "insert into public.import_runs (id, user_id, broker, origin, portfolio_ids, status, coverage_from, coverage_to, complete_through, coverage_source, plan_fingerprint)
  values ('$id','$U','IBKR','automated','{$X,$Y}','started','2026-03-01','2026-03-31','2026-03-31','report_metadata','synthetic')" >/dev/null; echo "$id"; }
# An automated commit of one new row into X, guarded by fingerprint $2 and no decision head.
auto_commit() { echo "select count(*) from public.ingest_commit('$U',
  '[{\"portfolio_id\":\"$X\",\"asset_id\":\"$A\",\"type\":\"BUY\",\"date\":\"2026-03-02\",\"quantity\":1,\"price\":1,\"fee\":0,\"notes\":\"conc\",\"created_at\":\"2026-12-22T12:00:00.000Z\",\"source_key\":\"zz:s5c:$1\"}]'::jsonb,
  '[]'::jsonb, null, '$1', null, '{\"decision_head\": null, \"ledger_fingerprint\": \"$2\"}'::jsonb);"; }
manual_commit() { echo "select count(*) from public.ingest_commit('$U', '[{\"portfolio_id\":\"$Y\",\"asset_id\":\"$A\",\"type\":\"BUY\",\"date\":\"2026-03-02\",\"quantity\":1,\"price\":1,\"fee\":0,\"notes\":\"conc-manual\",\"created_at\":\"2026-12-22T12:00:00.000Z\"}]'::jsonb);"; }
pause_rolled_back() { echo "begin; insert into public.automation_decisions (user_id, broker, kind, actor, follows, reason_code) values ('$U','IBKR','pause','job',null,'reconciliation_mismatch'); select pg_sleep(${1:-0}); rollback;"; }
held() { echo "begin;"; cat; echo "select pg_sleep(${1:-1.5}); commit;"; }
timed() { echo "select extract(epoch from clock_timestamp()) as t0 \\gset"; cat; echo "select 'elapsed=' || round((extract(epoch from clock_timestamp()) - :t0)::numeric, 1);"; }
waiting() { q "select count(*) from pg_stat_activity where application_name = '$1' and wait_event_type = 'Lock'"; }
elapsed() { grep -o 'elapsed=[0-9.]*' "$1" | tail -1 | cut -d= -f2; }
noerr() { ! grep -q ERROR "$@"; }
report() { if [ "$2" = ok ]; then echo "ok: $1"; else echo "FAILED: $1 — $3"; FAILED=1; fi; }

# pair <name> <expect: waits|free> <A sql> <B sql> <description> [B must fail with this text]
pair() {
  local n=$1 expect=$2 bfail=${6:-}
  printf '%s\n' "$3" | psql_ "s5-$n-A" >"$OUT/$n.a" 2>&1 &
  sleep 0.7
  printf '%s\n' "$4" | timed | psql_ "s5-$n-B" >"$OUT/$n.b" 2>&1 &
  sleep 0.6; local w; w=$(waiting "s5-$n-B"); wait
  local e; e=$(elapsed "$OUT/$n.b"); e=${e:-NA}
  local okerr=0
  if [ -n "$bfail" ]; then grep -q "$bfail" "$OUT/$n.b" && noerr "$OUT/$n.a" && okerr=1; e=$(awk -v w="$w" 'BEGIN{print (w==1)?"1.0":"0"}'); else noerr "$OUT/$n.a" "$OUT/$n.b" && okerr=1; fi
  if [ $okerr = 1 ] && { { [ "$expect" = waits ] && [ "$w" = 1 ]; } || { [ "$expect" = free ] && [ "$w" = 0 ] && awk "BEGIN{exit !($e < 0.5)}"; }; }; then
    report "$n ($expect${bfail:+, then refused: $bfail}): $5" ok
  else
    report "$n: $5" bad "expected $expect${bfail:+ + $bfail}, waiting=$w elapsed=$e :: $(tr '\n' ' ' < "$OUT/$n.a") :: $(tr '\n' ' ' < "$OUT/$n.b")"
  fi
}

# ---- 1. A guarded automated commit in progress blocks every accounting write; reads and other owners are free.
R=$(run); F=$(fp); pair guard_vs_pause waits "$(auto_commit "$R" "$F" | held 1.5)" "$(pause_rolled_back)" "a pause waits until the automated commit has finished"
R=$(run); F=$(fp); pair guard_vs_edit waits "$(auto_commit "$R" "$F" | held 1.5)" "update public.transactions set fee = 0.5 where id = '$T1';" "an edit of a scope transaction waits"
R=$(run); F=$(fp); pair guard_vs_delete waits "$(auto_commit "$R" "$F" | held 1.5)" "begin; delete from public.transactions where id = '$T3'; rollback;" "a delete of a scope transaction waits"
R=$(run); F=$(fp); pair guard_vs_insert waits "$(auto_commit "$R" "$F" | held 1.5)" "begin; insert into public.transactions (portfolio_id, asset_id, type, date, quantity, price, fee) values ('$Y','$A','BUY','2026-03-03',1,1,0); rollback;" "a new scope transaction waits (owner lock)"
R=$(run); F=$(fp); pair guard_vs_manual waits "$(auto_commit "$R" "$F" | held 1.5)" "begin; $(manual_commit) rollback;" "a manual import of the same owner waits"
R=$(run); F=$(fp); pair guard_vs_transfer waits "$(auto_commit "$R" "$F" | held 1.5)" "begin; insert into public.transfers (status, out_transaction_id, asset_id, quantity, native_cost, native_ccy) values ('external_out','$T2','$A',5,5,'GBP'); rollback;" "a new transfer waits"
R=$(run); F=$(fp); pair guard_vs_alias waits "$(auto_commit "$R" "$F" | held 1.5)" "begin; insert into public.asset_aliases (alias, asset_id) values ('ZZS5CONCALIAS','$A'); rollback;" "a new alias waits"
R=$(run); F=$(fp); pair guard_vs_asset waits "$(auto_commit "$R" "$F" | held 1.5)" "begin; update public.assets set price_multiplier = 0.01 where id = '$A'; rollback;" "an asset change waits"
R=$(run); F=$(fp); pair guard_vs_portfolio waits "$(auto_commit "$R" "$F" | held 1.5)" "begin; update public.portfolios set base_currency = 'USD' where id = '$X'; rollback;" "a portfolio change waits"
R=$(run); F=$(fp); pair guard_vs_reader free "$(auto_commit "$R" "$F" | held 1.5)" "select count(*) from public.transactions where portfolio_id = '$X'; select count(*) from public.assets; select public.ledger_fingerprint('$U', '{$X,$Y}');" "readers (and the fingerprint) are not blocked"
R=$(run); F=$(fp); pair guard_vs_other_owner free "$(auto_commit "$R" "$F" | held 1.5)" "begin; insert into public.transactions (portfolio_id, asset_id, type, date, quantity, price, fee) values ('$Z','$A','BUY','2026-03-03',1,1,0); rollback;" "another owner's insert is not blocked"

# ---- 2. A write in progress when the automated commit starts: the commit waits, then sees it and refuses.
R=$(run); F=$(fp); pair edit_then_guard waits "$(echo "update public.transactions set notes = 'edited' where id = '$T1';" | held 1.5)" "$(auto_commit "$R" "$F")" "an edit in progress: the commit waits, then refuses" "ledger_changed"
R=$(run); F=$(fp); pair delete_then_guard waits "$(echo "delete from public.transactions where id = '$T2';" | held 1.5)" "$(auto_commit "$R" "$F")" "a delete in progress: the commit waits, then refuses" "ledger_changed"
R=$(run); F=$(fp); pair insert_then_guard waits "$(echo "insert into public.transactions (portfolio_id, asset_id, type, date, quantity, price, fee) values ('$Y','$A','DIV','2026-03-04',0,0,0);" | held 1.5)" "$(auto_commit "$R" "$F")" "an insert in progress: the commit waits, then refuses" "ledger_changed"
R=$(run); F=$(fp); pair transfer_then_guard waits "$(echo "insert into public.transfers (status, out_transaction_id, asset_id, quantity, native_cost, native_ccy) values ('external_out','$T3','$A',6,6,'GBP');" | held 1.5)" "$(auto_commit "$R" "$F")" "a new transfer in progress: the commit waits, then refuses" "ledger_changed"
R=$(run); F=$(fp); pair alias_then_guard waits "$(echo "insert into public.asset_aliases (alias, asset_id) values ('ZZS5CONCALIAS2','$A');" | held 1.5)" "$(auto_commit "$R" "$F")" "a new alias in progress: the commit waits, then refuses" "ledger_changed"
R=$(run); F=$(fp); pair asset_then_guard waits "$(echo "update public.assets set price_multiplier = 0.5 where id = '$A';" | held 1.5)" "$(auto_commit "$R" "$F")" "an asset change in progress: the commit waits, then refuses" "ledger_changed"
R=$(run); F=$(fp); pair pause_then_guard waits "$(pause_rolled_back 1.5)" "$(auto_commit "$R" "$F")" "a pause in progress: the commit waits for it (rolled back here, so the commit then proceeds)"

# ---- 3. The refused commits wrote nothing; every successful one recorded its ledger fingerprints.
bad=$(q "select count(*) from public.import_runs where user_id = '$U' and origin = 'automated' and status = 'started'")
okruns=$(q "select count(*) from public.import_runs where user_id = '$U' and status = 'committed' and reconciliation->'ledger'->>'after' is not null and reconciliation->'ledger'->>'before' is not null")
keys=$(q "select count(*) from public.transactions where source_key like 'zz:s5c:%'")
# 11 + 1 commits succeeded (section 1 and pause_then_guard); 6 refused (section 2): their runs stay started (the job marks them failed).
if [ "$okruns" = 12 ] && [ "$keys" = 12 ] && [ "$bad" = 6 ]; then report "12 commits recorded ledger before/after; 6 refused runs wrote nothing (still started)" ok
else report "commit outcomes" bad "committed-with-ledger=$okruns keys=$keys started=$bad"; fi

# ---- 4. Lock-order hazard: a hand-written transaction that edits a scope row and THEN inserts for the
# same owner, racing an automated commit. PostgreSQL detects the deadlock and rolls one side back whole.
R=$(run); F=$(fp); before=$(q "select count(*) from public.transactions where portfolio_id in ('$X','$Y')")
printf '%s\n' "begin; update public.transactions set fee = 0.25 where id = '$T1'; select pg_sleep(1.5); insert into public.transactions (portfolio_id, asset_id, type, date, quantity, price, fee) values ('$X','$A','BUY','2026-03-05',1,1,0); commit;" | psql_ s5-dl-A >"$OUT/dl.a" 2>&1 &
sleep 0.7
printf '%s\n' "$(auto_commit "$R" "$F")" | psql_ s5-dl-B >"$OUT/dl.b" 2>&1 &
wait
after=$(q "select count(*) from public.transactions where portfolio_id in ('$X','$Y')")
dl=$(cat "$OUT/dl.a" "$OUT/dl.b" | grep -c "deadlock detected")
refused=$(grep -c "ledger_changed" "$OUT/dl.b")
if [ "$dl" = 1 ] && [ $((after - before)) = 1 ]; then report "edit-then-insert vs automated commit: deadlock detected, one side rolled back whole, the other committed (+1 row)" ok
elif [ "$dl" = 0 ] && [ "$refused" = 1 ] && [ $((after - before)) = 1 ]; then report "edit-then-insert vs automated commit: no deadlock; commit refused (ledger_changed), the edit+insert committed" ok
else report "lock-order hazard" bad "deadlocks=$dl refused=$refused rows+=$((after - before)) :: $(tr '\n' ' ' < "$OUT/dl.a") :: $(tr '\n' ' ' < "$OUT/dl.b")"; fi
echo "  (detail: $(grep -h -o 'deadlock detected\|ledger_changed' "$OUT/dl.a" "$OUT/dl.b" | tr '\n' ' ')side A: $(grep -q ERROR "$OUT/dl.a" && echo rolled-back || echo committed), side B: $(grep -q ERROR "$OUT/dl.b" && echo rolled-back || echo committed))"

if [ "$FAILED" = 0 ]; then echo "AUTOMATION COMMIT GUARD CONCURRENCY CHECKS PASSED"; else exit 1; fi
