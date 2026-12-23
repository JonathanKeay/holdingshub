#!/usr/bin/env bash
# End-to-end rehearsal of the production deployment on the DEV rehearsal stack (never DEV's
# own database, never production). Runs, on a fresh restore of a production backup, exactly
# the production order with the committed scripts:
#   restore -> prod-check (= production's CSV) -> six apply scripts -> pre-C15 correction ->
#   portfolio setup -> observe replay (before) -> catch-up import (preview, new asset, confirm)
#   -> duplicate re-import -> observe replay (after) -> changes-since and prod-check (after).
# Evidence (production data: keep in the protected store, never in Git) goes to OUT.
#
#   PROD_DATA=DIR end-to-end.sh BACKUP OUT V2_REPORT CONTROL_REPORT [PROD_CHECK_CSV] [--generate]
# PROD_DATA: the protected folder holding the generated data scripts (never in Git).
# --generate stops after the migrations and regenerates the data scripts into PROD_DATA.
# Run from the repository root of the worktree whose .env.local points at the rehearsal stack.
set -uo pipefail
BACKUP="$1"; OUT="$2"; V2="$3"; CONTROL="$4"; PRODCSV="${5:-}"; GEN=0
[[ "${*: -1}" == "--generate" ]] && GEN=1 && [[ "$PRODCSV" == "--generate" ]] && PRODCSV=""
KIT=deploy/broker-ingestion; C=supabase_db_holdingshub-rehearsal
PD="${PROD_DATA:?set PROD_DATA to the protected folder for the data scripts}"
[[ "$(sed -n 's/^SUPABASE_URL=//p' .env.local)" == "http://127.0.0.1:55421" ]] || { echo "Refused: .env.local is not the rehearsal stack." >&2; exit 2; }
install -d -m 700 "$OUT"; FAIL=0; T0=$(date +%s)
pass() { echo "PASS $*"; }; fail() { echo "FAIL $*"; FAIL=1; }
step() { echo; echo "== $(( $(date +%s) - T0 ))s  $*"; }
sql() { docker exec -i "$C" psql -U postgres -d postgres -X -q -At -F ' | ' -v ON_ERROR_STOP=1 "$@"; }
paste_run() { docker exec -i "$C" psql -U postgres -d postgres -X -q -At -F ' | ' -c "$(cat "$1")" 2>&1 | grep -v '^CONTEXT'; }
readonly_file() { docker exec -i "$C" psql -U postgres -d postgres -X -At --csv -v ON_ERROR_STOP=1 --single-transaction -c "set transaction read only" -f - < "$1" | sed '1{/^SET$/d}'; }
rowhash() { sql -c "select t.id||'|'||t.portfolio_id||'|'||md5((to_jsonb(t)-'source_key')::text) from public.transactions t order by t.id"; }
imp() { node_modules/.bin/tsx "$KIT/rehearsal/import.ts" "$@"; }
jget() { python3 -c "import json,sys; t=open(sys.argv[1]).read(); d=json.loads(t[t.find('{'):]); d=d.get('preview',d); print(eval(sys.argv[2], {}, {'d': d}))" "$@"; }

step "restore $(basename "$BACKUP")"
bash "$KIT/rehearsal/stack.sh" destroy >/dev/null 2>&1
bash "$KIT/rehearsal/stack.sh" start >/dev/null 2>&1 || { fail "stack start"; exit 1; }
bash "$KIT/rehearsal/stack.sh" restore "$BACKUP" > "$OUT/0-restore.txt" 2>&1
grep -q "^  none$" "$OUT/0-restore.txt" && pass "restore: no unexpected errors" || fail "restore errors (see 0-restore.txt)"
ISA=$(sql -c "select id from public.portfolios where import_name = 'IBKR ISA STK'"); TRD=$(sql -c "select id from public.portfolios where import_name = 'IBKR TRD STK'")
[[ -n "$ISA" && -n "$TRD" ]] || { fail "IBKR portfolios not found"; exit 1; }
readonly_file "$KIT/prod-check.sql" > "$OUT/1-prod-check-restored.csv"
if [[ -n "$PRODCSV" ]]; then
  diff <(tail -n +2 "$PRODCSV" | grep -v '^1,') <(grep -v '^1,' "$OUT/1-prod-check-restored.csv") > /dev/null \
    && pass "restored copy equals production's own check (every section but the check time)" || fail "restored copy differs from production's check"
fi
rowhash > "$OUT/tx-0-restored.txt"
SINCE=$(date -u '+%Y-%m-%d %H:%M:%S+00')
sed "s/timestamptz '2026-12-24 09:00:00+00'/timestamptz '$SINCE'/" "$KIT/rollback/changes-since.sql" > "$OUT/changes-since.sql"
readonly_file "$OUT/changes-since.sql" > "$OUT/2-changes-since-restored.csv"

step "six migrations"
(cd "$KIT/migrations" && sha256sum -c --quiet SHA256SUMS) && pass "apply scripts match their checksums" || fail "apply script checksums"
for f in "$KIT"/migrations/apply-*.sql; do
  v=$(basename "$f" .sql | cut -d- -f2); out=$(paste_run "$f" | tail -1)
  md5=$(sed -n "s/^-- version last: $v | .* | \([0-9a-f]\{32\}\)$/\1/p" "$f")
  [[ "$out" == *"$md5" && "$out" == "$v"* ]] && pass "$v applied and recorded (md5 $md5)" || fail "$v: $out"
done
rowhash > "$OUT/tx-1-migrated.txt"; cmp -s "$OUT/tx-0-restored.txt" "$OUT/tx-1-migrated.txt" && pass "transactions byte-identical after the migrations" || fail "transactions changed by the migrations"
readonly_file "$KIT/prod-check.sql" > "$OUT/3-prod-check-migrated.csv"
if (( GEN )); then python3 -I -B "$KIT/prod-data/gen_prod_data.py" --container "$C" --out "$PD"; echo "Generated the data scripts into PROD_DATA (stopped here)."; exit "$FAIL"; fi

step "data preparation"
(cd "$PD" && sha256sum -c --quiet SHA256SUMS) && pass "data scripts match their checksums" || fail "data script checksums"
out=$(paste_run "$PD/1-pre-c15-correction.sql" | tail -1); [[ "$out" == *" | 0 | "* ]] && pass "pre-C15 correction: $out (fx blank | remaining | transactions)" || fail "correction: $out"
rowhash > "$OUT/tx-2-corrected.txt"
n=$(diff "$OUT/tx-1-migrated.txt" "$OUT/tx-2-corrected.txt" | grep -c '^>'); o=$(diff "$OUT/tx-1-migrated.txt" "$OUT/tx-2-corrected.txt" | grep '^>' | grep -vcE "$ISA|$TRD")
[[ "$n" == 142 && "$o" == 0 ]] && pass "exactly 142 IBKR rows corrected, no other row touched" || fail "correction changed $n rows ($o outside IBKR)"
out=$(paste_run "$PD/2-portfolio-setup.sql"); [[ $(grep -c '2026-09-25' <<<"$out") == 2 ]] && pass "portfolio setup: $(tr '\n' ';' <<<"$out")" || fail "setup: $out"

step "observe replay before the catch-up (read-only)"
HOLDINGSHUB_CONFIG_DIR="$(dirname "$PWD")/conf" node_modules/.bin/tsx tools/ibkr-automation/observe.ts --v2 "$V2" --control "$CONTROL" > "$OUT/4-observe-before.txt" 2>&1
echo "observe before: exit $? — $(grep -m1 'PROPOSED OUTCOME' "$OUT/4-observe-before.txt" | cut -c1-140)"

step "catch-up import (as the Import page)"
imp preview "$V2" > "$OUT/5a-preview.json" 2>&1
st=$(jget "$OUT/5a-preview.json" "d['status']"); echo "first preview: $st $(jget "$OUT/5a-preview.json" "[t['ticker'] for t in (d.get('newTickers') or [])]")"
if [[ "$st" == needs_assets ]]; then imp create-assets "$V2" SNDK:USD > "$OUT/5b-assets.json" 2>&1; grep -q '"created"' "$OUT/5b-assets.json" && pass "new asset SNDK (USD) created" || fail "asset creation"; fi
imp preview "$V2" > "$OUT/5c-preview.json" 2>&1
echo "preview: $(jget "$OUT/5c-preview.json" "d['status'], {k:v for k,v in d['counts'].items() if v}")"
[[ $(jget "$OUT/5c-preview.json" "d['status']=='ready' and d['counts']['review']==0 and not d['holds'] and not d['hardStops']") == True ]] && pass "preview ready: no review items, holds or hard stops" || fail "preview not clean"
imp confirm "$V2" --expect-fingerprint "$(jget "$OUT/5c-preview.json" "d['fingerprint']")" > "$OUT/5d-confirm.txt" 2>&1
grep -q '"status": "complete"' "$OUT/5d-confirm.txt" && pass "import complete: $(grep -oE '"(adopted|inserted)": [0-9]+' "$OUT/5d-confirm.txt" | tr '\n' ' ')" || fail "confirm (see 5d-confirm.txt)"
rowhash > "$OUT/tx-3-imported.txt"
cmp -s <(grep -vE "$ISA|$TRD" "$OUT/tx-0-restored.txt") <(grep -vE "$ISA|$TRD" "$OUT/tx-3-imported.txt") && pass "every non-IBKR transaction byte-identical to the backup ($(grep -vcE "$ISA|$TRD" "$OUT/tx-0-restored.txt") rows)" || fail "non-IBKR rows changed"
ch=$(join -t'|' <(sort "$OUT/tx-2-corrected.txt") <(sort "$OUT/tx-3-imported.txt") | awk -F'|' '$3!=$5' | wc -l)
[[ "$ch" == 0 ]] && pass "no existing row changed by the import (adoption writes source keys only)" || fail "$ch existing rows changed by the import"

step "duplicate prevention"
imp confirm "$V2" > "$OUT/6-reimport.txt" 2>&1
grep -q '"status": "nothing_new"' "$OUT/6-reimport.txt" && pass "re-importing the same report records nothing new" || fail "re-import (see 6-reimport.txt)"
rowhash | cmp -s - "$OUT/tx-3-imported.txt" && pass "no transaction added or changed by the re-import" || fail "re-import changed data"

step "observe replay after the catch-up (read-only)"
HOLDINGSHUB_CONFIG_DIR="$(dirname "$PWD")/conf" node_modules/.bin/tsx tools/ibkr-automation/observe.ts --v2 "$V2" --control "$CONTROL" > "$OUT/7-observe-after.txt" 2>&1
rc=$?; grep -E 'projected_reconciliation|^Residual|PROPOSED' "$OUT/7-observe-after.txt" | cut -c1-150
[[ $rc == 0 ]] && grep -q 'would_record_nothing_new' "$OUT/7-observe-after.txt" && pass "automation would record nothing new; projected reconciliation OK" || fail "observe after (exit $rc)"

step "after-deployment records"
readonly_file "$OUT/changes-since.sql" > "$OUT/8-changes-since-after.csv"
readonly_file "$KIT/prod-check.sql" > "$OUT/9-prod-check-after.csv"
echo "transactions: $(sql -c 'select count(*) from public.transactions'); created since restore: $(grep -c '^created,transactions' "$OUT/8-changes-since-after.csv")"
echo; echo "== $(( $(date +%s) - T0 ))s  RESULT: $([[ $FAIL == 0 ]] && echo 'ALL CHECKS PASSED' || echo 'FAILURES ABOVE')"
exit "$FAIL"
