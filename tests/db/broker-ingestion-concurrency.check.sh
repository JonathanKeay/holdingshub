#!/usr/bin/env bash
# Concurrency checks for broker ingestion Phase 1, batch 2
# (supabase/migrations/20261217090000_broker_ingestion_foundation.sql).
#
# LOCAL DEV DATABASE ONLY. Never run against PROD.
# Two database sessions are needed, so throwaway fixtures (two auth users,
# three portfolios, one asset, two unkeyed transactions) are COMMITTED at the
# start and removed at the end (also on failure, via trap). Existing rows are
# never touched. Scenario writes are rolled back except where a scenario
# needs a committed result; those rows live in throwaway portfolios and are
# removed with the fixtures.
#
# Run:  bash tests/db/broker-ingestion-concurrency.check.sh
# Prints "BROKER INGESTION CONCURRENCY CHECKS PASSED"; exits 1 on any failure.
set -uo pipefail

C=supabase_db_holdingshub
U=00000000-0000-0000-0000-00000b2c0001   # owner 1
V=00000000-0000-0000-0000-00000b2c0002   # owner 2
X=00000000-0000-0000-0000-00000b2c00a1   # owner 1 (sorts before Y)
Y=00000000-0000-0000-0000-00000b2c00a2   # owner 1
Z=00000000-0000-0000-0000-00000b2c00b1   # owner 2
A=00000000-0000-0000-0000-00000b2c00f1
T1=00000000-0000-0000-0000-00000b2c00c1  # unkeyed row in X, edited during an adoption
T2=00000000-0000-0000-0000-00000b2c00c2  # unkeyed row in X, deleted during an adoption
OUT=$(mktemp -d)
FAILED=0

psql_() { docker exec -i -e PGAPPNAME="${1}" "$C" psql -U postgres -d postgres -v ON_ERROR_STOP=1 -At -q; }
q()     { docker exec "$C" psql -U postgres -d postgres -At -c "$1" </dev/null; }

cleanup() {
  q "delete from public.transactions where portfolio_id in ('$X','$Y','$Z');
     delete from public.portfolios where id in ('$X','$Y','$Z');
     delete from public.assets where id = '$A';
     delete from auth.users where id in ('$U','$V');" >/dev/null
  rm -rf "$OUT"
}
trap cleanup EXIT

q "insert into auth.users (id, aud, role, email) values
     ('$U','authenticated','authenticated','b2-concurrency-1@example.invalid'),
     ('$V','authenticated','authenticated','b2-concurrency-2@example.invalid');
   insert into public.portfolios (id, name, base_currency, user_id) values
     ('$X','ZZ B2 CONC X','GBP','$U'), ('$Y','ZZ B2 CONC Y','GBP','$U'), ('$Z','ZZ B2 CONC Z','GBP','$V');
   insert into public.assets (id, ticker, name, currency) values ('$A','ZZB2CONC','B2 concurrency asset','GBP');
   insert into public.transactions (id, portfolio_id, asset_id, type, date, quantity, price, fee, notes) values
     ('$T1','$X','$A','BUY','2026-03-01',4,1,0,'legacy'), ('$T2','$X','$A','BUY','2026-03-01',5,1,0,'legacy');" >/dev/null

ins()  { echo "insert into public.transactions (portfolio_id, asset_id, type, date, quantity, price, fee, notes) values ('$1','$A','BUY','2026-03-02',1,1,0,'conc');"; }
row()  { echo "{\"portfolio_id\":\"$1\",\"asset_id\":\"$A\",\"type\":\"BUY\",\"date\":\"2026-03-02\",\"quantity\":1,\"price\":1,\"fee\":0,\"notes\":\"conc\",\"created_at\":\"2026-12-16T12:00:00.000Z\",\"source_key\":${2:-null}}"; }
commit_fn() { echo "select count(*) from public.ingest_commit('${2:-$U}', '[$1]'::jsonb);"; }
adopt_fn()  { echo "select count(*) from public.ingest_commit('$U', '[]'::jsonb, '[{\"transaction_id\":\"$1\",\"source_key\":\"$2\",\"expected\":{\"portfolio_id\":\"$X\",\"asset_id\":\"$A\",\"type\":\"BUY\",\"date\":\"2026-03-01\",\"quantity\":$3,\"price\":1,\"fee\":0,\"cash_value\":null}}]'::jsonb);"; }
# A single multi-row INSERT statement, exactly like the CSV import's, whose
# rows go to the given portfolios in the given order; slowed between rows
# when $3 = slow, to hold the first lock while asking for the next.
csv_insert() { echo "insert into public.transactions (portfolio_id, asset_id, type, date, quantity, price, fee, notes)
  select v.p, '$A', 'BUY', '2026-03-02', 1, 1, 0, concat('conc', case when v.n = 2 and '${3:-}' = 'slow' then pg_sleep(1.5)::text end)
    from (values (1, '$1'::uuid), (2, '$2'::uuid)) v(n, p) order by v.n;"; }
timed() { echo "select extract(epoch from clock_timestamp()) as t0 \\gset"; cat; echo "select 'elapsed=' || round((extract(epoch from clock_timestamp()) - :t0)::numeric, 1);"; }
waiting() { q "select count(*) from pg_stat_activity where application_name = '$1' and wait_event_type = 'Lock'"; }
elapsed() { grep -o 'elapsed=[0-9.]*' "$1" | tail -1 | cut -d= -f2; }
noerr() { ! grep -q ERROR "$@"; }
report() { if [ "$2" = ok ]; then echo "ok: $1"; else echo "FAILED: $1 — $3"; FAILED=1; fi; }

# Runs session A (held open) and, 0.7 s later, session B; checks whether B
# waited for A. Usage: pair <name> <expect: waits|free> <A sql> <B sql>
pair() {
  local n=$1 expect=$2
  printf '%s\n' "$3" | psql_ "b2-$n-A" >"$OUT/$n.a" 2>&1 &
  sleep 0.7
  printf '%s\n' "$4" | psql_ "b2-$n-B" >"$OUT/$n.b" 2>&1 &
  sleep 0.6; local w; w=$(waiting "b2-$n-B"); wait
  local e; e=$(elapsed "$OUT/$n.b"); e=${e:-NA}
  if noerr "$OUT/$n.a" "$OUT/$n.b" && { { [ "$expect" = waits ] && [ "$w" = 1 ] && awk "BEGIN{exit !($e >= 1.0)}"; } || { [ "$expect" = free ] && awk "BEGIN{exit !($e < 0.5)}"; }; }; then
    report "$n ($expect, B took ${e}s): $5" ok
  else
    report "$n: $5" bad "expected $expect, waiting=$w elapsed=$e $(cat "$OUT/$n.a" "$OUT/$n.b")"
  fi
}
HOLD="select pg_sleep(2.5); rollback;"

pair 1 waits  "begin; $(ins $X) $HOLD"  "begin; $(ins $X | timed) rollback;" \
  "two inserts into the same portfolio serialise"
pair 2 waits  "begin; $(ins $X) $HOLD"  "begin; $(ins $Y | timed) rollback;" \
  "same owner, different portfolios serialise (per-owner lock)"
pair 3 free   "begin; $(ins $X) $HOLD"  "begin; $(ins $Z | timed) rollback;" \
  "different owners do not wait for each other (inserts)"
pair 4 free   "begin; $(commit_fn "$(row $X '"K4"')") $HOLD"  "begin; $(commit_fn "$(row $Z '"K4"')" $V | timed) rollback;" \
  "different owners do not wait for each other (two ingest_commits)"
pair 5 waits  "begin; $(commit_fn "$(row $X '"K5"')") $HOLD"  "begin; $(ins $Y | timed) rollback;" \
  "a CSV-style insert waits for an in-progress ingest_commit of the same owner"
pair 6 waits  "begin; set local role authenticated; select set_config('request.jwt.claims', '{\"sub\":\"$U\",\"role\":\"authenticated\"}', true); $(ins $Y) $HOLD" \
              "begin; $(commit_fn "$(row $X '"K6"')" | timed) rollback;" \
  "ingest_commit waits for a signed-in user's manual entry (lock taken under RLS)"
pair 7 waits  "begin; $(csv_insert $X $Y) $HOLD"  "begin; $(csv_insert $Y $X | timed) rollback;" \
  "two multi-portfolio CSV inserts of one owner serialise"

# 8. Same source key committed twice at once: exactly one row; the other is
#    refused as a stale plan, never a duplicate.
{ echo "begin;"; commit_fn "$(row $X '"K8"')"; echo "select pg_sleep(2); commit;"; } | psql_ b2-8-A >"$OUT/8a" 2>&1 &
sleep 0.7; commit_fn "$(row $X '"K8"')" | psql_ b2-8-B >"$OUT/8b" 2>&1 &
wait; n=$(q "select count(*) from public.transactions where source_key = 'K8'")
[ "$n" = 1 ] && grep -q "stale_plan" "$OUT/8b" && noerr "$OUT/8a" && report "8 same key committed concurrently: 1 row, second refused (stale plan)" ok || report "8 same key concurrently" bad "rows=$n $(cat "$OUT"/8*)"

# 9-10. The two deadlock cases found in the first trial, now pass/fail:
#    a multi-portfolio CSV insert [Y, X], slowed between rows, racing
#    (9) an ingest_commit over [X, Y]; (10) a CSV insert over [X, Y].
for n in 9 10; do
  { echo "begin;"; csv_insert $Y $X slow; echo "rollback;"; } | psql_ b2-$n-A >"$OUT/$n.a" 2>&1 &
  sleep 0.5
  if [ $n = 9 ]; then B="begin; $(commit_fn "$(row $X),$(row $Y)") rollback;"; else B="begin; $(csv_insert $X $Y) rollback;"; fi
  printf '%s\n' "$B" | psql_ b2-$n-B >"$OUT/$n.b" 2>&1 &
  wait
  if noerr "$OUT/$n.a" "$OUT/$n.b"; then report "$n no deadlock: multi-portfolio CSV insert vs $([ $n = 9 ] && echo ingest_commit || echo another CSV insert) in opposite order — both completed" ok
  else report "$n deadlock check" bad "$(cat "$OUT/$n.a" "$OUT/$n.b")"; fi
done

# 11. An adoption while someone edits the target row: the commit waits for
#     the edit, then sees the new value and refuses (stale plan).
{ echo "begin; update public.transactions set quantity = 40 where id = '$T1'; select pg_sleep(2); commit;"; } | psql_ b2-11-A >"$OUT/11a" 2>&1 &
sleep 0.7; adopt_fn $T1 K11 4 | psql_ b2-11-B >"$OUT/11b" 2>&1 &
wait; k=$(q "select coalesce(source_key, 'none') from public.transactions where id = '$T1'")
[ "$k" = none ] && grep -q "stale_plan" "$OUT/11b" && noerr "$OUT/11a" && report "11 adoption during an edit of its target: waited, then refused; no key written" ok || report "11 adoption vs edit" bad "key=$k $(cat "$OUT"/11*)"

# 12. An adoption while someone deletes the target row: refused (stale plan).
{ echo "begin; delete from public.transactions where id = '$T2'; select pg_sleep(2); commit;"; } | psql_ b2-12-A >"$OUT/12a" 2>&1 &
sleep 0.7; adopt_fn $T2 K12 5 | psql_ b2-12-B >"$OUT/12b" 2>&1 &
wait; n=$(q "select count(*) from public.transactions where id = '$T2' or source_key = 'K12'")
[ "$n" = 0 ] && grep -q "stale_plan" "$OUT/12b" && noerr "$OUT/12a" && report "12 adoption during a delete of its target: refused; nothing written" ok || report "12 adoption vs delete" bad "rows=$n $(cat "$OUT"/12*)"

# 13. An adoption that matches, with no interference, succeeds (control).
adopt_fn $T1 K13 40 | psql_ b2-13 >"$OUT/13" 2>&1
k=$(q "select coalesce(source_key, 'none') from public.transactions where id = '$T1'")
[ "$k" = K13 ] && noerr "$OUT/13" && report "13 control: an unchanged adoption target receives its key" ok || report "13 control adoption" bad "key=$k $(cat "$OUT/13")"

n=$(q "select count(*) from public.transactions where portfolio_id in ('$X','$Y','$Z') and id <> '$T1' and source_key is distinct from 'K8'")
[ "$n" = 0 ] && report "nothing left behind by rolled-back or refused scenarios" ok || report "leftovers" bad "rows=$n"

[ $FAILED = 0 ] && echo "BROKER INGESTION CONCURRENCY CHECKS PASSED" || { echo "BROKER INGESTION CONCURRENCY CHECKS FAILED"; exit 1; }
