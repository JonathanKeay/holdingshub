#!/usr/bin/env python3
"""Generate the production apply scripts for the six broker-ingestion migrations.

Each generated apply-<version>.sql is pure ASCII (safe to paste into the Supabase
dashboard SQL editor) and atomic. Its DO block:
  1. checks the embedded statements are undamaged (md5),
  2. checks the order: this version absent, the previous one present, nothing later,
  3. runs the statements,
  4. records the migration-history row exactly as the Supabase CLI records it,
  5. checks the objects this migration must leave behind, including EXECUTE grants.
Any failure rolls everything back. The final SELECT shows the ingestion history rows.

The statements are the Supabase CLI's own split of each committed migration file, kept in
cli-statements.json. They were taken from a database where `supabase migration up` applied
them (the rehearsal stack: `rehearsal/stack.sh migrate`). On every run the generator checks
that they reproduce each committed file exactly (only whitespace and the separating
semicolons left over).

  gen_apply.py                                                 # writes apply-*.sql + SHA256SUMS
  gen_apply.py --container supabase_db_holdingshub-rehearsal   # first refresh cli-statements.json
"""
import argparse, base64, glob, hashlib, json, os, re, subprocess, sys, textwrap

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
MIGRATIONS = os.path.join(REPO, "supabase", "migrations")
SEP = "\n--SEP--\n"

# Production history before these six (verified 25-09-2026: 13 rows incl. 100025 and C18).
ORDER = ["20260924130000", "20261217090000", "20261218090000", "20261219090000",
         "20261220090000", "20261221090000", "20261222090000"]

SERVICE_ONLY = "has_function_privilege('service_role', '{f}', 'execute') and not has_function_privilege('anon', '{f}', 'execute') and not has_function_privilege('authenticated', '{f}', 'execute')"
COMMIT_ARGS = {
    "20261217090000": "uuid, jsonb, jsonb, jsonb, uuid",
    "20261218090000": "uuid, jsonb, jsonb, jsonb, uuid",
    "20261219090000": "uuid, jsonb, jsonb, jsonb, uuid, jsonb",
    "20261220090000": "uuid, jsonb, jsonb, jsonb, uuid, jsonb",
    "20261221090000": "uuid, jsonb, jsonb, jsonb, uuid, jsonb",
    "20261222090000": "uuid, jsonb, jsonb, jsonb, uuid, jsonb, jsonb",
}


def checks(version):
    """(description, SQL boolean) pairs that must all be true after this migration."""
    commit = f"public.ingest_commit({COMMIT_ARGS[version]})"
    c = [("ingest_commit has the expected signature, service_role only",
          f"to_regprocedure('{commit}') is not null and (select count(*) from pg_proc where proname = 'ingest_commit' and pronamespace = 'public'::regnamespace) = 1 and "
          + SERVICE_ONLY.format(f=commit))]
    col = lambda t, n: f"exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = '{t}' and column_name = '{n}')"
    trg = lambda n: f"exists (select 1 from pg_trigger where tgname = '{n}' and not tgisinternal)"
    if version == "20261217090000":
        c += [("transactions.source_key, portfolios.broker_account_ref and ingest_baseline exist",
               " and ".join([col("transactions", "source_key"), col("portfolios", "broker_account_ref"), col("portfolios", "ingest_baseline")])),
              ("import_runs and import_acknowledgements exist with row level security",
               "(select count(*) from pg_class where relnamespace = 'public'::regnamespace and relname in ('import_runs', 'import_acknowledgements') and relrowsecurity) = 2"),
              ("source-key and owner-lock triggers exist",
               trg("transactions_source_key_write_once") + " and " + trg("transactions_owner_insert_lock"))]
    if version == "20261221090000":
        c += [("automation_decisions exists with row level security and its three triggers",
               "(select relrowsecurity from pg_class where oid = to_regclass('public.automation_decisions')) and "
               "(select count(*) from pg_trigger where tgrelid = to_regclass('public.automation_decisions') and not tgisinternal) = 3"),
              ("import_runs.resolved_at exists", col("import_runs", "resolved_at")),
              ("resolve_held_run exists", "exists (select 1 from pg_proc where proname = 'resolve_held_run' and pronamespace = 'public'::regnamespace)")]
    if version == "20261222090000":
        c += [("ledger_fingerprint exists, service_role only",
               "to_regprocedure('public.ledger_fingerprint(uuid, uuid[])') is not null and " + SERVICE_ONLY.format(f="public.ledger_fingerprint(uuid, uuid[])")),
              ("automation_decisions has its four triggers",
               "(select count(*) from pg_trigger where tgrelid = to_regclass('public.automation_decisions') and not tgisinternal) = 4"),
              ("import_runs_success_needs_coverage constraint exists",
               "exists (select 1 from pg_constraint where conname = 'import_runs_success_needs_coverage')")]
    return c


def load_statements(container):
    q = ("select json_agg(json_build_object('version', version, 'name', name, 'statements', statements) order by version) "
         "from supabase_migrations.schema_migrations where version >= '20261217'")
    out = subprocess.run(["docker", "exec", "-i", container, "psql", "-U", "postgres", "-d", "postgres", "-At", "-c", q],
                         check=True, capture_output=True, text=True).stdout
    return json.loads(out)


def verify_against_file(row):
    files = glob.glob(os.path.join(MIGRATIONS, row["version"] + "_*.sql"))
    if len(files) != 1 or not files[0].endswith(f"{row['version']}_{row['name']}.sql"):
        sys.exit(f"{row['version']}: committed migration file not found or name differs")
    text, pos, left = open(files[0], encoding="utf-8").read(), 0, []
    for st in row["statements"]:
        i = text.find(st, pos)
        if i < 0:
            sys.exit(f"{row['version']}: a statement is not in the committed file in order")
        left.append(text[pos:i]); pos = i + len(st)
    left.append(text[pos:])
    rest = re.sub(r"\s+", "", "".join(left))
    if rest != ";" * len(row["statements"]):
        sys.exit(f"{row['version']}: the statements do not cover the committed file exactly")
    return hashlib.sha256(text.encode()).hexdigest()


def b64_literal(s):
    b = base64.b64encode(s.encode("utf-8")).decode("ascii")
    return "\n".join(textwrap.wrap(b, 96))


def generate(row, file_sha):
    v, name, stmts = row["version"], row["name"], row["statements"]
    prev = ORDER[ORDER.index(v) - 1]
    md5 = hashlib.md5(SEP.join(stmts).encode("utf-8")).hexdigest()
    arr = ",\n".join(f"    convert_from(decode('\n{b64_literal(s)}\n', 'base64'), 'UTF8')" for s in stmts)
    chk = "\n".join(f"  if not ({sql}) then\n    raise exception 'HH-APPLY {v}: check failed: {desc}; nothing changed';\n  end if;"
                    for desc, sql in checks(v))
    sql = f"""-- HoldingsHub broker ingestion: apply migration {v}_{name} to PRODUCTION.
-- Generated by deploy/broker-ingestion/migrations/gen_apply.py from the committed file
-- supabase/migrations/{v}_{name}.sql (sha256 {file_sha}).
--
-- Run ONLY with the owner's explicit approval for this production step, after the previous
-- migration ({prev}). Paste the whole file into the Supabase dashboard SQL editor and run it once.
-- Atomic: on any failure nothing is changed and the editor shows an error starting
-- "HH-APPLY {v}". On success the result lists the ingestion history rows, with this
-- version last: {v} | {name} | {len(stmts)} | {md5}
do $hh_apply$
declare
  v_stmts text[] := array[
{arr}
  ];
  v_stmt text;
begin
  if md5(array_to_string(v_stmts, E'\\n--SEP--\\n')) <> '{md5}' then
    raise exception 'HH-APPLY {v}: the script text is damaged (statements md5 %); nothing changed',
      md5(array_to_string(v_stmts, E'\\n--SEP--\\n'));
  end if;
  if exists (select 1 from supabase_migrations.schema_migrations where version = '{v}') then
    raise exception 'HH-APPLY {v}: already recorded in the migration history; nothing changed';
  end if;
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '{prev}') then
    raise exception 'HH-APPLY {v}: the previous migration {prev} is not recorded; nothing changed';
  end if;
  if exists (select 1 from supabase_migrations.schema_migrations where version > '{v}') then
    raise exception 'HH-APPLY {v}: a later migration is already recorded; nothing changed';
  end if;

  foreach v_stmt in array v_stmts loop
    execute v_stmt;
  end loop;

  insert into supabase_migrations.schema_migrations (version, name, statements)
  values ('{v}', '{name}', v_stmts);

{chk}
end
$hh_apply$;

select version, name, coalesce(array_length(statements, 1), 0) as statements,
       md5(array_to_string(statements, E'\\n--SEP--\\n')) as statements_md5
from supabase_migrations.schema_migrations where version >= '20261217' order by version;
"""
    if any(ord(ch) > 127 for ch in sql):
        sys.exit(f"{v}: generated script is not pure ASCII")
    return sql, md5


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--container", help="refresh cli-statements.json from this database container (CLI-applied history)")
    a = ap.parse_args()
    src = os.path.join(HERE, "cli-statements.json")
    if a.container:
        with open(src, "w") as f:
            json.dump(load_statements(a.container), f, indent=1, ensure_ascii=True)
    rows = json.load(open(src))
    if [r["version"] for r in rows] != ORDER[1:]:
        sys.exit("expected exactly the six ingestion migrations in the source history")
    sums = []
    for r in rows:
        sql, md5 = generate(r, verify_against_file(r))
        out = os.path.join(HERE, f"apply-{r['version']}.sql")
        with open(out, "w", encoding="ascii", newline="\n") as f:
            f.write(sql)
        sums.append(f"{hashlib.sha256(sql.encode()).hexdigest()}  apply-{r['version']}.sql")
        print(f"apply-{r['version']}.sql  {len(r['statements'])} statements  md5 {md5}")
    with open(os.path.join(HERE, "SHA256SUMS"), "w") as f:
        f.write("\n".join(sums) + "\n")


if __name__ == "__main__":
    main()
