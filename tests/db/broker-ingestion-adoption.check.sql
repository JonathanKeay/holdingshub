-- Database checks for broker ingestion step 2, batch 2b: adoption writes
-- source_key and nothing else
-- (supabase/migrations/20261220090000_ingest_commit_adoption_full_row_check.sql;
-- docs/BROKER-INGESTION-DESIGN.md §16).
--
-- LOCAL DEV DATABASE ONLY. Never run against PROD. Everything runs inside
-- one transaction that ALWAYS rolls back: a throwaway auth user, portfolio,
-- asset, transactions, run and a temporary test trigger (limited to this
-- file's own rows) are created and discarded. Existing rows are only READ.
--
-- Run:
--   docker exec -i supabase_db_holdingshub psql -U postgres -v ON_ERROR_STOP=1 \
--     < tests/db/broker-ingestion-adoption.check.sql
-- Prints "BROKER INGESTION ADOPTION DB CHECKS PASSED" on success; any failed
-- check raises an error.

begin;

-- ---------------------------------------------------------------- fixtures
insert into auth.users (id, aud, role, email) values
  ('00000000-0000-0000-0000-000000b2b001', 'authenticated', 'authenticated', 'b2b-check-owner@example.invalid');
insert into public.portfolios (id, name, base_currency, user_id) values
  ('00000000-0000-0000-0000-000000b2b0a1', 'ZZ B2B CHECK', 'GBP', '00000000-0000-0000-0000-000000b2b001');
insert into public.assets (id, ticker, name, currency) values
  ('00000000-0000-0000-0000-000000b2b0f1', 'ZZB2BCHECK', 'B2B check asset', 'GBP');

create function pg_temp.expect_rejected(label text, stmt text, expected_sqlstate text, expected_text text default null) returns void
language plpgsql as $$
begin
  begin
    execute stmt;
  exception when others then
    if sqlstate = expected_sqlstate and (expected_text is null or sqlerrm like '%' || expected_text || '%') then
      raise notice 'ok (rejected, %): %', sqlstate, label;
      return;
    end if;
    raise exception 'FAILED: % — expected SQLSTATE % (%), got % (%)', label, expected_sqlstate, expected_text, sqlstate, sqlerrm;
  end;
  raise exception 'FAILED: % — statement was accepted but should have been rejected', label;
end $$;

create function pg_temp.expect_accepted(label text, stmt text) returns void
language plpgsql as $$
begin
  begin
    execute stmt;
  exception when others then
    raise exception 'FAILED: % — expected success, got % (%)', label, sqlstate, sqlerrm;
  end;
  raise notice 'ok (accepted): %', label;
end $$;

create function pg_temp.check(label text, ok boolean) returns void
language plpgsql as $$
begin
  if ok is distinct from true then raise exception 'FAILED: %', label; end if;
  raise notice 'ok: %', label;
end $$;

-- An existing (legacy, unkeyed) transaction, inserted directly. The mirror
-- trigger also runs on insert and would fill the empty field, so these rows
-- are inserted with triggers off (session_replication_role = replica, for
-- this insert only), as historical rows written before the trigger existed.
create function pg_temp.legacy(p_id text, typ text, cash numeric, cash_ccy text, settle numeric, settle_ccy text,
                               notes text default 'legacy') returns void
language plpgsql as $$
begin
  set local session_replication_role = replica;
  insert into public.transactions (id, portfolio_id, asset_id, type, date, created_at, quantity, price, fee,
                                   cash_value, cash_ccy, settle_value, settle_ccy, gbp_value, notes)
  values (p_id::uuid, '00000000-0000-0000-0000-000000b2b0a1', '00000000-0000-0000-0000-000000b2b0f1', typ,
          '2026-03-02', '2026-03-02T09:00:00.000Z', 4, 1.25, 0, cash, cash_ccy, settle, settle_ccy, 5, notes);
  set local session_replication_role = origin;
end $$;

-- An adoption exactly as the planner builds it (expected = the stored values).
create function pg_temp.adopt(p_id text, k text) returns jsonb
language sql as $$
  select jsonb_build_object('transaction_id', t.id, 'source_key', k,
    'expected', jsonb_build_object('portfolio_id', t.portfolio_id, 'asset_id', t.asset_id, 'type', t.type,
      'date', to_char(t.date at time zone 'UTC', 'YYYY-MM-DD'), 'quantity', t.quantity, 'price', t.price,
      'fee', t.fee, 'cash_value', t.cash_value))
    from public.transactions t where t.id = p_id::uuid
$$;

-- A new row as the import row builder shapes it.
create function pg_temp.r(k text, created text) returns jsonb
language sql as $$
  select jsonb_build_object(
    'portfolio_id', '00000000-0000-0000-0000-000000b2b0a1', 'asset_id', '00000000-0000-0000-0000-000000b2b0f1',
    'type', 'BUY', 'date', '2026-03-09', 'created_at', created, 'quantity', 1, 'price', 2, 'fee', 0,
    'cash_value', 2, 'cash_ccy', 'GBP', 'settle_value', 2, 'settle_ccy', 'GBP',
    'cash_fx_to_portfolio', null, 'notes', 'b2b new', 'split_factor', null, 'source_key', k)
$$;

-- Every column but source_key, as the function compares it.
create function pg_temp.row_without_key(p_id text) returns jsonb
language sql as $$ select to_jsonb(t) - 'source_key' from public.transactions t where t.id = p_id::uuid $$;

create temp table snap (id text primary key, row jsonb);

-- (A cash value always needs a cash currency: cash_value_requires_ccy.)
select pg_temp.legacy('00000000-0000-0000-0000-000000b2b101', 'BUY',  5,    'GBP', 5,    'GBP');  -- normal
select pg_temp.legacy('00000000-0000-0000-0000-000000b2b102', 'BUY',  null, 'GBP', 5,    'GBP');  -- trigger fills cash_value
select pg_temp.legacy('00000000-0000-0000-0000-000000b2b103', 'BUY',  null, null,  null, 'GBP');  -- trigger fills cash_ccy
select pg_temp.legacy('00000000-0000-0000-0000-000000b2b104', 'SELL', null, null,  5,    'USD');  -- trigger fills both
select pg_temp.legacy('00000000-0000-0000-0000-000000b2b105', 'DIV',  null, null,  5,    'GBP');  -- trigger ignores DIV
select pg_temp.legacy('00000000-0000-0000-0000-000000b2b106', 'BUY',  5,    'GBP', 5,    'GBP', 'legacy notes');    -- test trigger target
select pg_temp.legacy('00000000-0000-0000-0000-000000b2b107', 'BUY',  5,    'GBP', 5,    'GBP', 'legacy created');  -- test trigger target
select pg_temp.legacy('00000000-0000-0000-0000-000000b2b108', 'SELL', 5,    'GBP', 5,    'GBP');  -- normal
insert into snap select t.id::text, pg_temp.row_without_key(t.id::text) from public.transactions t
 where t.portfolio_id = '00000000-0000-0000-0000-000000b2b0a1';

do $$ begin
  perform pg_temp.check('fixtures: rows 102-104 are in the state the mirror trigger would change',
    (select count(*) from public.transactions where id in ('00000000-0000-0000-0000-000000b2b102',
       '00000000-0000-0000-0000-000000b2b103', '00000000-0000-0000-0000-000000b2b104')
       and (cash_value is null or cash_ccy is null)) = 3);
end $$;

insert into public.import_runs (id, user_id, broker, origin, portfolio_ids,
                                coverage_from, coverage_to, complete_through, coverage_source, plan_fingerprint) values
  ('00000000-0000-0000-0000-000000b2b0e1', '00000000-0000-0000-0000-000000b2b001', 'IBKR', 'manual',
   '{00000000-0000-0000-0000-000000b2b0a1}', '2026-03-01', '2026-03-31', '2026-03-31', 'user_stated', 'fp');

-- ---------------------------------------------------------------- 1. the mirror trigger: refused, all or nothing
select pg_temp.expect_rejected('adopting a BUY whose empty cash_value the trigger would fill',
  format($s$select * from public.ingest_commit('00000000-0000-0000-0000-000000b2b001', %L::jsonb, %L::jsonb, null, '00000000-0000-0000-0000-000000b2b0e1')$s$,
         jsonb_build_array(pg_temp.r('B2B-NEW-1', '2026-12-16T12:00:00.000Z')),
         jsonb_build_array(pg_temp.adopt('00000000-0000-0000-0000-000000b2b101', 'B2B-K-101'),
                           pg_temp.adopt('00000000-0000-0000-0000-000000b2b102', 'B2B-K-102'))),
  'HH409', 'adoption_changed_row');
do $$ begin
  perform pg_temp.check('refusal rolled back everything: no key on either target, the new row not inserted',
    not exists (select 1 from public.transactions where source_key like 'B2B-%'));
  perform pg_temp.check('refusal left the run open and unchanged',
    (select status = 'started' and counts = '{}'::jsonb and transfer_transaction_ids = '{}'::uuid[]
       from public.import_runs where id = '00000000-0000-0000-0000-000000b2b0e1'));
  perform pg_temp.check('refusal left the historical row exactly as it was (cash_value still empty, not repaired)',
    (select pg_temp.row_without_key('00000000-0000-0000-0000-000000b2b102') = row from snap where id = '00000000-0000-0000-0000-000000b2b102'));
end $$;

select pg_temp.expect_rejected('adopting a BUY whose empty cash_ccy the trigger would fill',
  format($s$select * from public.ingest_commit('00000000-0000-0000-0000-000000b2b001', '[]'::jsonb, %L::jsonb)$s$,
         jsonb_build_array(pg_temp.adopt('00000000-0000-0000-0000-000000b2b103', 'B2B-K-103'))), 'HH409', 'adoption_changed_row');
select pg_temp.expect_rejected('adopting a SELL whose empty cash_value and cash_ccy the trigger would fill',
  format($s$select * from public.ingest_commit('00000000-0000-0000-0000-000000b2b001', '[]'::jsonb, %L::jsonb)$s$,
         jsonb_build_array(pg_temp.adopt('00000000-0000-0000-0000-000000b2b104', 'B2B-K-104'))), 'HH409', 'adoption_changed_row');

-- ---------------------------------------------------------------- 2. any other column, through any trigger
create function public.zz_b2b_check_touch() returns trigger language plpgsql as $$
begin
  if new.id = '00000000-0000-0000-0000-000000b2b106' then new.notes := new.notes || ' (changed)'; end if;
  if new.id = '00000000-0000-0000-0000-000000b2b107' then new.created_at := new.created_at + interval '1 ms'; end if;
  return new;
end $$;
create trigger zz_b2b_check_touch before update on public.transactions
  for each row when (new.id in ('00000000-0000-0000-0000-000000b2b106', '00000000-0000-0000-0000-000000b2b107'))
  execute function public.zz_b2b_check_touch();

select pg_temp.expect_rejected('an update trigger changing notes (a column the old check did not compare)',
  format($s$select * from public.ingest_commit('00000000-0000-0000-0000-000000b2b001', '[]'::jsonb, %L::jsonb)$s$,
         jsonb_build_array(pg_temp.adopt('00000000-0000-0000-0000-000000b2b106', 'B2B-K-106'))), 'HH409', 'adoption_changed_row');
select pg_temp.expect_rejected('an update trigger changing created_at (replay order)',
  format($s$select * from public.ingest_commit('00000000-0000-0000-0000-000000b2b001', '[]'::jsonb, %L::jsonb)$s$,
         jsonb_build_array(pg_temp.adopt('00000000-0000-0000-0000-000000b2b107', 'B2B-K-107'))), 'HH409', 'adoption_changed_row');
drop trigger zz_b2b_check_touch on public.transactions;
drop function public.zz_b2b_check_touch();

-- ---------------------------------------------------------------- 3. each adoption applied exactly once
select pg_temp.expect_rejected('the same transaction adopted twice in one call (same key)',
  format($s$select * from public.ingest_commit('00000000-0000-0000-0000-000000b2b001', '[]'::jsonb, %L::jsonb)$s$,
         jsonb_build_array(pg_temp.adopt('00000000-0000-0000-0000-000000b2b101', 'B2B-K-101'),
                           pg_temp.adopt('00000000-0000-0000-0000-000000b2b101', 'B2B-K-101'))), 'HH409', 'adoption_changed_row');
select pg_temp.expect_rejected('the same transaction adopted twice in one call (two keys)',
  format($s$select * from public.ingest_commit('00000000-0000-0000-0000-000000b2b001', '[]'::jsonb, %L::jsonb)$s$,
         jsonb_build_array(pg_temp.adopt('00000000-0000-0000-0000-000000b2b101', 'B2B-K-101a'),
                           pg_temp.adopt('00000000-0000-0000-0000-000000b2b101', 'B2B-K-101b'))), 'HH409', 'adoption_changed_row');
do $$ begin
  perform pg_temp.check('after every refusal, no fixture row has a key and every fixture row is unchanged',
    not exists (select 1 from public.transactions where source_key like 'B2B-%')
    and (select bool_and(pg_temp.row_without_key(s.id) = s.row) from snap s));
end $$;

-- ---------------------------------------------------------------- 4. normal adoption still works, and changes only source_key
select pg_temp.expect_accepted('adoption of unaffected rows (BUY, SELL, and a DIV with empty cash side) with a new row, in a run',
  format($s$select * from public.ingest_commit('00000000-0000-0000-0000-000000b2b001', %L::jsonb, %L::jsonb, null, '00000000-0000-0000-0000-000000b2b0e1')$s$,
         jsonb_build_array(pg_temp.r('B2B-NEW-2', '2026-12-16T12:00:01.000Z')),
         jsonb_build_array(pg_temp.adopt('00000000-0000-0000-0000-000000b2b101', 'B2B-K-101'),
                           pg_temp.adopt('00000000-0000-0000-0000-000000b2b105', 'B2B-K-105'),
                           pg_temp.adopt('00000000-0000-0000-0000-000000b2b108', 'B2B-K-108'))));
do $$ begin
  perform pg_temp.check('adopted rows: the intended key, every other column identical (incl. date, created_at, notes, gbp_value)',
    (select bool_and(t.source_key = 'B2B-K-' || right(s.id, 3) and pg_temp.row_without_key(s.id) = s.row)
       from snap s join public.transactions t on t.id = s.id::uuid
      where s.id in ('00000000-0000-0000-0000-000000b2b101', '00000000-0000-0000-0000-000000b2b105', '00000000-0000-0000-0000-000000b2b108')));
  perform pg_temp.check('rows held back (trigger-affected) are untouched and unkeyed',
    (select bool_and(t.source_key is null and pg_temp.row_without_key(s.id) = s.row)
       from snap s join public.transactions t on t.id = s.id::uuid
      where s.id in ('00000000-0000-0000-0000-000000b2b102', '00000000-0000-0000-0000-000000b2b103', '00000000-0000-0000-0000-000000b2b104')));
  perform pg_temp.check('the new row was inserted and the run committed with 1 inserted, 3 adopted',
    exists (select 1 from public.transactions where source_key = 'B2B-NEW-2')
    and (select status = 'committed' and counts = '{"inserted": 1, "adopted": 3}'::jsonb
           from public.import_runs where id = '00000000-0000-0000-0000-000000b2b0e1'));
end $$;

-- ---------------------------------------------------------------- 5. the DEV data itself (read only)
do $$ begin
  perform pg_temp.check('no existing transaction outside this check is in a state the mirror trigger would change',
    (select count(*) from public.transactions
      where portfolio_id <> '00000000-0000-0000-0000-000000b2b0a1'
        and upper(type) in ('BUY', 'SELL')
        and ((cash_value is null and settle_value is not null) or (cash_ccy is null and settle_ccy is not null))) = 0);
end $$;

select 'BROKER INGESTION ADOPTION DB CHECKS PASSED' as result;
rollback;
