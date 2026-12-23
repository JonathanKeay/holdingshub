#!/usr/bin/env python3
"""Generate production's data-preparation scripts from a restored production backup.

Run against the rehearsal stack AFTER the six migrations and BEFORE any data change:
  gen_prod_data.py --container supabase_db_holdingshub-rehearsal --out DIR
DIR must be an existing owner-only folder OUTSIDE the repository (the protected evidence
store): the generated scripts embed production row ids and checksums and are never committed.

Writes (pure ASCII, one atomic DO block each, then a result SELECT):
  1-pre-c15-correction.sql   the one-off pre-C15 zero-vs-blank correction (142 IBKR rows)
  1-pre-c15-reverse.sql      its exact reverse (only valid before any import changes those rows)
  2-portfolio-setup.sql      broker_account_ref (IBKR:<account number from the portfolio name>)
                             and ingest_baseline 2026-09-25 for the two IBKR portfolios
  SHA256SUMS
The scripts contain transaction and portfolio ids and checksums only: no amounts, notes or
account numbers (the account number is read from the portfolio name inside the database).
The two IBKR portfolios are found by import name, so no production id is kept in this file.
"""
import argparse, hashlib, os, subprocess, sys

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
ISA = TRD = SCOPE = None
EXPECTED = None


def q(container, sql):
    return subprocess.run(["docker", "exec", "-i", container, "psql", "-U", "postgres", "-d", "postgres", "-At", "-F", "|", "-v", "ON_ERROR_STOP=1"],
                          input=sql, check=True, capture_output=True, text=True).stdout.strip()


def main():
    global ISA, TRD, SCOPE, EXPECTED
    ap = argparse.ArgumentParser(); ap.add_argument("--container", required=True); ap.add_argument("--out", required=True); a = ap.parse_args()
    out = os.path.realpath(a.out)
    if not os.path.isdir(out) or os.path.islink(a.out) or (os.stat(out).st_mode & 0o077) or out == REPO or out.startswith(REPO + os.sep):
        sys.exit("--out must be an existing owner-only (700) folder outside the repository.")
    ids = q(a.container, "select string_agg(import_name || '=' || id, ',' order by import_name) from public.portfolios where import_name in ('IBKR ISA STK', 'IBKR TRD STK');")
    found = dict(x.split("=") for x in ids.split(",")) if ids else {}
    if set(found) != {"IBKR ISA STK", "IBKR TRD STK"}: sys.exit("The two IBKR portfolios were not found exactly once each.")
    ISA, TRD = found["IBKR ISA STK"], found["IBKR TRD STK"]
    EXPECTED = {(ISA, "FXM"): 88, (TRD, "FXM"): 45, (TRD, "SPL"): 1, (ISA, "TIN"): 8}
    SCOPE = f"""t.portfolio_id in ('{ISA}', '{TRD}')
      and ((t.type in ('FXM', 'SPL') and t.cash_fx_to_portfolio = 0) or (t.type = 'TIN' and t.cash_value = 0))"""
    rows = [l.split("|") for l in q(a.container, f"""select t.id, t.portfolio_id, t.type,
        md5((to_jsonb(t) - 'source_key')::text),
        md5((to_jsonb(t) - 'source_key' - case when t.type = 'TIN' then 'cash_value' else 'cash_fx_to_portfolio' end)::text),
        coalesce(t.source_key, '')
      from public.transactions t where {SCOPE} order by t.id;""").splitlines()]
    counts = {}
    for r in rows:
        counts[(r[1], r[2])] = counts.get((r[1], r[2]), 0) + 1
        if r[5]: sys.exit("a row in scope already has a source key: refusing")
    if counts != EXPECTED: sys.exit(f"unexpected scope {counts}")
    others = q(a.container, f"select count(*) || '|' || md5(string_agg(t.id || ':' || md5((to_jsonb(t) - 'source_key')::text), ',' order by t.id)) from public.transactions t where t.portfolio_id in ('{ISA}', '{TRD}') and t.id not in (select t.id from public.transactions t where {SCOPE});")
    n_others, md5_others = others.split("|")
    set_md5 = hashlib.md5(",".join(f"{r[0]}:{r[3]}" for r in rows).encode()).hexdigest()
    values = ",\n".join(f"    ('{r[0]}'::uuid, '{r[2]}', '{r[3]}', '{r[4]}')" for r in rows)
    names = q(a.container, f"select id || '|' || import_name || '|' || right(substring(name from '\\((U[0-9]{{7}})\\)$'), 3) from public.portfolios where id in ('{ISA}', '{TRD}') order by id;").splitlines()
    tail = {n.split("|")[0]: (n.split("|")[1], n.split("|")[2]) for n in names}
    if tail.get(ISA, ("",))[0] != "IBKR ISA STK" or tail.get(TRD, ("",))[0] != "IBKR TRD STK": sys.exit("IBKR portfolios not as expected")
    portfolios_rest = q(a.container, f"select md5(string_agg((to_jsonb(p) - 'broker_account_ref' - 'ingest_baseline')::text, ',' order by p.id)) from public.portfolios p where p.id in ('{ISA}', '{TRD}');")

    common_scope = f"""  -- The two IBKR portfolios, as checked by the read-only production check.
  if (select count(*) from public.portfolios where (id, import_name) in (('{ISA}'::uuid, 'IBKR ISA STK'), ('{TRD}'::uuid, 'IBKR TRD STK'))) <> 2 then
    raise exception 'HH-DATA: the two IBKR portfolios are not as expected; nothing changed';
  end if;"""

    correction = f"""-- HoldingsHub broker ingestion: one-off pre-C15 zero-vs-blank correction, PRODUCTION.
-- Generated by deploy/broker-ingestion/prod-data/gen_prod_data.py from the production backup of
-- 23-12-2026, restored and migrated on the DEV rehearsal stack.
--
-- Run ONLY with the owner's explicit approval (a specific exception to transaction immutability,
-- as approved for DEV on 17-12-2026), after the six migrations and before any IBKR import.
-- 142 IBKR rows written by the Power Query before C15 hold 0 where the native import (and
-- DEV, since 17-12) holds blank: 88 + 45 FXM and 1 SPL cash_fx_to_portfolio, 8 ISA TIN
-- cash_value. Without this, the catch-up import cannot adopt these rows (they differ from
-- IBKR's report in that one field) and stops for review. Each row changes in that one field
-- only, 0 -> blank; ids, dates and every other value stay as they are.
-- Atomic: any failed check stops it with nothing changed ("HH-DATA ...").
-- Expected result: corrected_fx 134, corrected_tin 8, remaining_zero_shape 0.
do $hh_data$
declare
  v_fx int; v_tin int;
begin
{common_scope}
  create temp table hh_c15 (id uuid primary key, type text, full_md5 text, rest_md5 text) on commit drop;
  insert into hh_c15 values
{values};
  -- Exactly these 142 rows are in the pre-C15 shape, each exactly as in the backup, none keyed.
  if (select count(*) from public.transactions t where {SCOPE}) <> 142
     or exists (select 1 from public.transactions t where {SCOPE} and t.id not in (select id from hh_c15))
     or (select md5(string_agg(t.id || ':' || md5((to_jsonb(t) - 'source_key')::text), ',' order by t.id))
           from public.transactions t join hh_c15 h on h.id = t.id) <> '{set_md5}'
     or exists (select 1 from public.transactions t join hh_c15 h on h.id = t.id where t.source_key is not null) then
    raise exception 'HH-DATA: the 142 rows are not exactly as in the backup; nothing changed';
  end if;
  -- Every other IBKR transaction exactly as in the backup (the rehearsed state).
  if (select count(*) || '|' || md5(string_agg(t.id || ':' || md5((to_jsonb(t) - 'source_key')::text), ',' order by t.id))
        from public.transactions t where t.portfolio_id in ('{ISA}', '{TRD}') and t.id not in (select id from hh_c15)) <> '{n_others}|{md5_others}' then
    raise exception 'HH-DATA: the other IBKR transactions differ from the rehearsed backup; nothing changed';
  end if;
  -- Every transaction outside the 142 (any portfolio), recorded to prove this script leaves it untouched.
  create temp table hh_others on commit drop as
    select t.id, md5((to_jsonb(t) - 'source_key')::text) as row_md5 from public.transactions t where t.id not in (select id from hh_c15);

  update public.transactions t set cash_fx_to_portfolio = null
    from hh_c15 h where h.id = t.id and h.type in ('FXM', 'SPL') and t.cash_fx_to_portfolio = 0;
  get diagnostics v_fx = row_count;
  update public.transactions t set cash_value = null
    from hh_c15 h where h.id = t.id and h.type = 'TIN' and t.cash_value = 0;
  get diagnostics v_tin = row_count;
  if v_fx <> 134 or v_tin <> 8 then
    raise exception 'HH-DATA: corrected % + % rows, expected 134 + 8; nothing changed', v_fx, v_tin;
  end if;

  -- Only the one field changed on each row, and it is now blank.
  if exists (select 1 from public.transactions t join hh_c15 h on h.id = t.id
             where md5((to_jsonb(t) - 'source_key' - case when t.type = 'TIN' then 'cash_value' else 'cash_fx_to_portfolio' end)::text) <> h.rest_md5
                or (h.type = 'TIN' and t.cash_value is not null) or (h.type <> 'TIN' and t.cash_fx_to_portfolio is not null)) then
    raise exception 'HH-DATA: a corrected row changed in more than the one field; nothing changed';
  end if;
  if (select count(*) from public.transactions t where t.id not in (select id from hh_c15)) <> (select count(*) from hh_others)
     or exists (select 1 from hh_others o left join public.transactions t on t.id = o.id
                where t.id is null or md5((to_jsonb(t) - 'source_key')::text) <> o.row_md5) then
    raise exception 'HH-DATA: another transaction changed; nothing changed';
  end if;
end
$hh_data$;

select (select count(*) from public.transactions where portfolio_id in ('{ISA}', '{TRD}') and type in ('FXM', 'SPL') and cash_fx_to_portfolio is null) as fx_blank,
       (select count(*) from public.transactions t where {SCOPE}) as remaining_zero_shape,
       (select count(*) from public.transactions) as transactions;
"""

    reverse = f"""-- HoldingsHub broker ingestion: REVERSE of the pre-C15 correction, PRODUCTION.
-- Generated with 1-pre-c15-correction.sql. Use only on the owner's decision, and only while
-- those 142 rows are otherwise exactly as the correction left them (before any import touches
-- them). Restores 0 in the one field of each row and checks every row ends exactly as in the
-- backup. Atomic ("HH-DATA ..."). Expected result: restored 142.
do $hh_data$
declare
  v_fx int; v_tin int;
begin
{common_scope}
  create temp table hh_c15 (id uuid primary key, type text, full_md5 text, rest_md5 text) on commit drop;
  insert into hh_c15 values
{values};
  if exists (select 1 from hh_c15 h left join public.transactions t on t.id = h.id
             where t.id is null or t.source_key is not null
                or md5((to_jsonb(t) - 'source_key' - case when t.type = 'TIN' then 'cash_value' else 'cash_fx_to_portfolio' end)::text) <> h.rest_md5
                or (h.type = 'TIN' and t.cash_value is not null) or (h.type <> 'TIN' and t.cash_fx_to_portfolio is not null)) then
    raise exception 'HH-DATA: the 142 rows are not exactly in the corrected state; nothing changed';
  end if;
  update public.transactions t set cash_fx_to_portfolio = 0 from hh_c15 h where h.id = t.id and h.type in ('FXM', 'SPL');
  get diagnostics v_fx = row_count;
  update public.transactions t set cash_value = 0 from hh_c15 h where h.id = t.id and h.type = 'TIN';
  get diagnostics v_tin = row_count;
  if v_fx <> 134 or v_tin <> 8
     or exists (select 1 from public.transactions t join hh_c15 h on h.id = t.id where md5((to_jsonb(t) - 'source_key')::text) <> h.full_md5) then
    raise exception 'HH-DATA: the rows do not end exactly as in the backup; nothing changed';
  end if;
end
$hh_data$;

select count(*) as restored from public.transactions t where {SCOPE};
"""

    setup = f"""-- HoldingsHub broker ingestion: IBKR portfolio setup, PRODUCTION.
-- Generated by deploy/broker-ingestion/prod-data/gen_prod_data.py.
--
-- Run ONLY with the owner's explicit approval, after the six migrations (and after
-- 1-pre-c15-correction.sql). For the two IBKR portfolios only:
--   broker_account_ref = 'IBKR:' + the account number already in the portfolio's name
--                        (the native import's positive account identity, as on DEV);
--   ingest_baseline    = 2026-09-25 (the reconciled baseline, as on DEV).
-- The account numbers are not in this script: they are read from the names in the database,
-- and checked against their last three digits. Nothing else changes, on any portfolio.
-- Atomic ("HH-DATA ..."). Expected result: two rows, account_ref IBKR:U...868 and IBKR:U...190,
-- baseline 2026-09-25.
do $hh_data$
declare
  v_n int;
begin
{common_scope}
  if (select count(*) from public.portfolios where id = '{ISA}' and name ~ '\\(U[0-9]{{4}}{tail[ISA][1]}\\)$') <> 1
     or (select count(*) from public.portfolios where id = '{TRD}' and name ~ '\\(U[0-9]{{4}}{tail[TRD][1]}\\)$') <> 1 then
    raise exception 'HH-DATA: the IBKR portfolio names do not carry the expected account numbers; nothing changed';
  end if;
  if exists (select 1 from public.portfolios where broker_account_ref is not null or ingest_baseline is not null) then
    raise exception 'HH-DATA: an account reference or baseline is already set; nothing changed';
  end if;
  if (select md5(string_agg((to_jsonb(p) - 'broker_account_ref' - 'ingest_baseline')::text, ',' order by p.id)) from public.portfolios p
        where p.id in ('{ISA}', '{TRD}')) <> '{portfolios_rest}' then
    raise exception 'HH-DATA: the IBKR portfolios differ from the rehearsed backup; nothing changed';
  end if;
  create temp table hh_other_portfolios on commit drop as
    select p.id, md5(to_jsonb(p)::text) as row_md5 from public.portfolios p where p.id not in ('{ISA}', '{TRD}');

  update public.portfolios
     set broker_account_ref = 'IBKR:' || substring(name from '\\((U[0-9]{{7}})\\)$'), ingest_baseline = date '2026-09-25'
   where id in ('{ISA}', '{TRD}');
  get diagnostics v_n = row_count;
  if v_n <> 2
     or (select count(*) from public.portfolios where broker_account_ref ~ '^IBKR:U[0-9]{{7}}$' and ingest_baseline = date '2026-09-25') <> 2
     or (select count(*) from public.portfolios where broker_account_ref is not null or ingest_baseline is not null) <> 2
     or (select md5(string_agg((to_jsonb(p) - 'broker_account_ref' - 'ingest_baseline')::text, ',' order by p.id)) from public.portfolios p
           where p.id in ('{ISA}', '{TRD}')) <> '{portfolios_rest}'
     or (select count(*) from public.portfolios where id not in ('{ISA}', '{TRD}')) <> (select count(*) from hh_other_portfolios)
     or exists (select 1 from hh_other_portfolios o left join public.portfolios p on p.id = o.id where p.id is null or md5(to_jsonb(p)::text) <> o.row_md5) then
    raise exception 'HH-DATA: the portfolio setup did not end as expected; nothing changed';
  end if;
end
$hh_data$;

select import_name, regexp_replace(broker_account_ref, 'U[0-9]{{4}}', 'U...') as account_ref, ingest_baseline
from public.portfolios where broker_account_ref is not null order by import_name;
"""
    sums = []
    for name, text in [("1-pre-c15-correction.sql", correction), ("1-pre-c15-reverse.sql", reverse), ("2-portfolio-setup.sql", setup)]:
        if any(ord(c) > 127 for c in text): sys.exit(f"{name} is not pure ASCII")
        with open(os.open(os.path.join(out, name), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="ascii", newline="\n") as f: f.write(text)
        sums.append(f"{hashlib.sha256(text.encode()).hexdigest()}  {name}")
        print(name, len(text.splitlines()), "lines")
    with open(os.open(os.path.join(out, "SHA256SUMS"), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f: f.write("\n".join(sums) + "\n")


if __name__ == "__main__":
    main()
