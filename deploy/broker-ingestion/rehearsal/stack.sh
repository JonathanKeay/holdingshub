#!/usr/bin/env bash
# Rehearsal stack for the broker-ingestion production deployment (DEV host only).
# A SEPARATE local Supabase project ("holdingshub-rehearsal", ports 554xx) holding a
# restored copy of a production backup. It never touches DEV's own database (54322)
# and never connects to production.
#
#   stack.sh init                 create ~/holdingshub-rehearsal (700) from the repo config
#   stack.sh start | stop | status
#   stack.sh restore DUMP         restore a pg_dump custom-format backup into the rehearsal database
#   stack.sh migrate              apply the repository's pending migrations with the Supabase CLI
#   stack.sh psql [ARGS]          psql to the rehearsal database
#   stack.sh destroy              stop and delete the stack and its data volume
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
DIR="${HOLDINGSHUB_REHEARSAL_DIR:-$HOME/holdingshub-rehearsal}"
PROJECT=holdingshub-rehearsal
DB_CONTAINER="supabase_db_${PROJECT}"
SB=("$REPO/node_modules/.bin/supabase" --workdir "$DIR")
[[ "$(hostname)" == "holdingshub-prod" ]] && { echo "Refused: the rehearsal stack runs on DEV only." >&2; exit 2; }
need_dir() { [[ -f "$DIR/supabase/config.toml" ]] || { echo "Run: stack.sh init" >&2; exit 2; }; }
dbq() { docker exec -i "$DB_CONTAINER" psql -U postgres -d postgres -v ON_ERROR_STOP=1 "$@"; }

case "${1:-}" in
  init)
    [[ -e "$DIR" ]] && { echo "Refused: $DIR already exists." >&2; exit 2; }
    install -d -m 700 "$DIR" "$DIR/supabase"
    # The DEV config with: another project id, ports 554xx, and only db + API + auth.
    python3 - "$REPO/supabase/config.toml" "$DIR/supabase/config.toml" <<'PY'
import re, sys
s = open(sys.argv[1]).read()
s = re.sub(r'(?m)^project_id = ".*"', 'project_id = "holdingshub-rehearsal"', s)
s = re.sub(r'(?m)^(\s*(?:shadow_)?port\s*=\s*)543(\d\d)\b', lambda m: f"{m.group(1)}554{m.group(2)}", s)
s = re.sub(r'(?m)^(\s*inbucket_port\s*=\s*)543(\d\d)\b', lambda m: f"{m.group(1)}554{m.group(2)}", s)
section, out = None, []
for line in s.splitlines():
    h = re.match(r'^\[([^\]]+)\]', line)
    if h: section = h.group(1)
    if section in ('realtime', 'studio', 'local_smtp', 'inbucket', 'storage', 'edge_runtime', 'analytics', 'db.seed', 'db.migrations') and re.match(r'^enabled\s*=', line):
        line = 'enabled = false'
    out.append(line)
open(sys.argv[2], 'w').write("\n".join(out) + "\n")
PY
    grep -q 'port = 54322' "$DIR/supabase/config.toml" && { echo "Refused: port rewrite failed." >&2; exit 2; }
    echo "Created $DIR (ports 554xx). Next: stack.sh start" ;;
  start) need_dir; "${SB[@]}" start; "${SB[@]}" status ;;
  stop) need_dir; "${SB[@]}" stop ;;
  status) need_dir; "${SB[@]}" status ;;
  restore)
    need_dir; DUMP="${2:?usage: stack.sh restore DUMP}"
    [[ -f "$DUMP" ]] || { echo "No such file: $DUMP" >&2; exit 2; }
    n="$(dbq -At -c "select count(*) from pg_tables where schemaname='public'")"
    [[ "$n" == "0" ]] || { echo "Refused: the rehearsal database already has $n public tables; destroy and start again." >&2; exit 2; }
    LOG="$DIR/restore-$(date -u +%Y%m%dT%H%M%SZ).log"
    # 1. No automatic grants to anon/authenticated on restored objects: the backup's own
    #    GRANT/REVOKE and ALTER DEFAULT PRIVILEGES entries then reproduce production exactly.
    for t in tables sequences functions; do
      dbq -q -c "alter default privileges for role postgres in schema public revoke all on $t from anon, authenticated"
    done
    dbq -q -c "create schema supabase_migrations"
    docker cp "$DUMP" "$DB_CONTAINER:/tmp/restore.dump"
    {
      # 2. Users first (public tables reference auth.users), then the migration history, then public.
      docker exec "$DB_CONTAINER" pg_restore -U postgres -d postgres --no-owner --data-only -n auth -t users /tmp/restore.dump; echo "auth.users exit $?"
      docker exec "$DB_CONTAINER" pg_restore -U postgres -d postgres --no-owner -n supabase_migrations /tmp/restore.dump; echo "history exit $?"
      docker exec "$DB_CONTAINER" pg_restore -U postgres -d postgres --no-owner -n public /tmp/restore.dump; echo "public exit $?"
    } > "$LOG" 2>&1 || true
    docker exec "$DB_CONTAINER" rm -f /tmp/restore.dump
    chmod 600 "$LOG"
    echo "Restore log: $LOG"
    grep -E "exit [0-9]+$" "$LOG"
    echo "Errors other than the expected Supabase platform default-privilege ones:"
    grep -E "^pg_restore: error" -A1 "$LOG" | grep -vE "^--$|permission denied to change default privileges|ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin|^pg_restore: error: could not execute query: ERROR:  permission denied to change default privileges" || echo "  none"
    dbq -At -F ' | ' -c "select 'transactions', count(*) from public.transactions union all select 'portfolios', count(*) from public.portfolios union all select 'auth.users', count(*) from auth.users union all select 'history rows', count(*) from supabase_migrations.schema_migrations" ;;
  migrate)
    # Applies the repository's pending migrations with the Supabase CLI itself, so the
    # rehearsal database records them exactly as the CLI does. The folder handed to the CLI
    # holds the files already in this database's history plus every newer file.
    need_dir; M="$DIR/supabase/migrations"; rm -rf "$M"; install -d -m 700 "$M"
    applied="$(dbq -At -c "select version from supabase_migrations.schema_migrations order by version")"
    last="$(echo "$applied" | tail -1)"
    for f in "$REPO"/supabase/migrations/*.sql; do
      v="$(basename "$f" | cut -d_ -f1)"
      if grep -qx "$v" <<<"$applied" || [[ "$v" > "$last" ]]; then cp "$f" "$M/"; fi
    done
    "${SB[@]}" migration up --db-url "postgresql://postgres:postgres@127.0.0.1:55422/postgres"
    rm -rf "$M"
    dbq -At -F ' | ' -c "select version, name, coalesce(array_length(statements,1),0) from supabase_migrations.schema_migrations where version > '$last' order by version" ;;
  psql) need_dir; shift; dbq "$@" ;;
  destroy) need_dir; "${SB[@]}" stop --no-backup; echo "Stopped and deleted the rehearsal stack's data. Folder kept: $DIR" ;;
  *) sed -n 2,12p "$0"; exit 2 ;;
esac
