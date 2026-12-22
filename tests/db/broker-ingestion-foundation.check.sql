-- Database checks for broker ingestion Phase 1, batch 2
-- (supabase/migrations/20261217090000_broker_ingestion_foundation.sql;
-- docs/BROKER-INGESTION-DESIGN.md §6, §10).
--
-- LOCAL DEV DATABASE ONLY. Never run against PROD. Everything runs inside
-- one transaction that ALWAYS rolls back: throwaway auth users, portfolios,
-- an asset and transactions are created and discarded. Existing rows are
-- only READ (the precision check copies every existing transaction's values
-- into throwaway portfolios); no existing row is changed.
--
-- Run:
--   docker exec -i supabase_db_holdingshub psql -U postgres -v ON_ERROR_STOP=1 \
--     < tests/db/broker-ingestion-foundation.check.sql
-- Prints "BROKER INGESTION FOUNDATION DB CHECKS PASSED" on success; any
-- failed check raises an error. Concurrency (two sessions) is checked
-- separately by tests/db/broker-ingestion-concurrency.check.sh.

begin;

-- ---------------------------------------------------------------- fixtures
insert into auth.users (id, aud, role, email) values
  ('00000000-0000-0000-0000-00000b200001', 'authenticated', 'authenticated', 'b2-check-owner-a@example.invalid'),
  ('00000000-0000-0000-0000-00000b200002', 'authenticated', 'authenticated', 'b2-check-owner-b@example.invalid');

insert into public.portfolios (id, name, base_currency, user_id) values
  ('00000000-0000-0000-0000-00000b2000a1', 'ZZ B2 CHECK A1', 'GBP', '00000000-0000-0000-0000-00000b200001'),
  ('00000000-0000-0000-0000-00000b2000a2', 'ZZ B2 CHECK A2', 'GBP', '00000000-0000-0000-0000-00000b200001'),
  ('00000000-0000-0000-0000-00000b2000a3', 'ZZ B2 CHECK A3', 'GBP', '00000000-0000-0000-0000-00000b200001'),
  ('00000000-0000-0000-0000-00000b2000b1', 'ZZ B2 CHECK B1', 'GBP', '00000000-0000-0000-0000-00000b200002');

insert into public.assets (id, ticker, name, currency) values
  ('00000000-0000-0000-0000-00000b2000f1', 'ZZB2CHECK', 'B2 check asset', 'GBP');

create function pg_temp.expect_rejected(label text, stmt text, expected_sqlstate text) returns void
language plpgsql as $$
begin
  begin
    execute stmt;
  exception when others then
    if sqlstate = expected_sqlstate then
      raise notice 'ok (rejected, %): %', sqlstate, label;
      return;
    end if;
    raise exception 'FAILED: % — expected SQLSTATE %, got % (%)', label, expected_sqlstate, sqlstate, sqlerrm;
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

-- A transaction row exactly as the import row builder shapes it
-- (src/lib/importTransactions.ts), plus an optional source_key.
create function pg_temp.r(pid text, k text, qty numeric, created text, price numeric default 1.25) returns jsonb
language sql as $$
  select jsonb_build_object(
    'portfolio_id', pid, 'asset_id', '00000000-0000-0000-0000-00000b2000f1', 'type', 'BUY',
    'date', '2026-03-02', 'created_at', created, 'quantity', qty, 'price', price, 'fee', 0,
    'cash_value', qty * price, 'cash_ccy', 'GBP', 'settle_value', qty * price, 'settle_ccy', 'GBP',
    'cash_fx_to_portfolio', null, 'notes', 'b2 check', 'split_factor', null, 'source_key', k)
$$;

-- 23505 unique_violation, 23514 check_violation, 42501 insufficient_privilege /
-- permission denied, HH409 stale plan (deliberate refusal; 40001 until batch 5), 22023 invalid parameter.

-- ---------------------------------------------------------------- 1. permissions
do $$ begin
  perform pg_temp.check('anon cannot execute ingest_commit',
    not has_function_privilege('anon', 'public.ingest_commit(uuid,jsonb,jsonb,jsonb,uuid,jsonb,jsonb)', 'execute'));
  perform pg_temp.check('authenticated cannot execute ingest_commit',
    not has_function_privilege('authenticated', 'public.ingest_commit(uuid,jsonb,jsonb,jsonb,uuid,jsonb,jsonb)', 'execute'));
  perform pg_temp.check('service_role can execute ingest_commit',
    has_function_privilege('service_role', 'public.ingest_commit(uuid,jsonb,jsonb,jsonb,uuid,jsonb,jsonb)', 'execute'));
  perform pg_temp.check('ingest_commit is SECURITY INVOKER (no privilege elevation)',
    not (select prosecdef from pg_proc where oid = 'public.ingest_commit(uuid,jsonb,jsonb,jsonb,uuid,jsonb,jsonb)'::regprocedure));
  perform pg_temp.check('ingest_commit has a fixed search_path',
    (select proconfig::text from pg_proc where oid = 'public.ingest_commit(uuid,jsonb,jsonb,jsonb,uuid,jsonb,jsonb)'::regprocedure) like '%search_path=public, pg_temp%');
  perform pg_temp.check('anon/authenticated have no access to import_runs',
    not has_table_privilege('anon', 'public.import_runs', 'select,insert,update,delete')
    and not has_table_privilege('authenticated', 'public.import_runs', 'select,insert,update,delete'));
  perform pg_temp.check('anon/authenticated have no access to import_acknowledgements',
    not has_table_privilege('anon', 'public.import_acknowledgements', 'select,insert,update,delete')
    and not has_table_privilege('authenticated', 'public.import_acknowledgements', 'select,insert,update,delete'));
  perform pg_temp.check('lock and write-once triggers run with the writer''s own rights (not SECURITY DEFINER)',
    (select bool_and(not prosecdef) from pg_proc where oid in ('public.transactions_owner_insert_lock()'::regprocedure, 'public.transactions_source_key_write_once()'::regprocedure)));
  perform pg_temp.check('owner insert lock is a BEFORE INSERT row trigger on transactions',
    exists (select 1 from pg_trigger where tgname = 'transactions_owner_insert_lock' and tgrelid = 'public.transactions'::regclass and not tgisinternal));
  perform pg_temp.check('RLS enabled on both new tables',
    (select bool_and(relrowsecurity) from pg_class where oid in ('public.import_runs'::regclass, 'public.import_acknowledgements'::regclass)));
  perform pg_temp.check('existing transactions/portfolios policies unchanged in number',
    (select count(*) from pg_policies where schemaname = 'public' and tablename in ('transactions', 'portfolios')) = 8);
end $$;

-- As a signed-in browser user: the commit function is refused outright.
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000b200001","role":"authenticated"}', true);
select pg_temp.expect_rejected('authenticated user calling ingest_commit',
  $s$select * from public.ingest_commit('00000000-0000-0000-0000-00000b200001', '[]'::jsonb)$s$, '42501');
select pg_temp.expect_rejected('authenticated user reading import_runs',
  $s$select count(*) from public.import_runs$s$, '42501');
-- Manual entry (Add form / cash tool) still works for a signed-in user: the
-- insert-lock trigger runs under their rights.
select pg_temp.expect_accepted('manual entry as signed-in owner (insert-lock trigger under user rights)',
  $s$insert into public.transactions (portfolio_id, asset_id, type, date, quantity, price, fee, cash_value, cash_ccy, settle_value, settle_ccy, notes)
     values ('00000000-0000-0000-0000-00000b2000a3', '00000000-0000-0000-0000-00000b2000f1', 'BUY', '2026-03-01', 1, 1, 0, 1, 'GBP', 1, 'GBP', 'manual')$s$);
select pg_temp.expect_rejected('manual entry into another user''s portfolio still blocked by RLS',
  $s$insert into public.transactions (portfolio_id, asset_id, type, date, quantity, price, fee, cash_value, cash_ccy)
     values ('00000000-0000-0000-0000-00000b2000b1', '00000000-0000-0000-0000-00000b2000f1', 'BUY', '2026-03-01', 1, 1, 0, 1, 'GBP')$s$, '42501');
reset role;

-- ---------------------------------------------------------------- 2. source_key uniqueness + write-once
select pg_temp.expect_accepted('first keyed row',
  $s$insert into public.transactions (portfolio_id, asset_id, type, date, quantity, price, fee, source_key)
     values ('00000000-0000-0000-0000-00000b2000a1', '00000000-0000-0000-0000-00000b2000f1', 'BUY', '2026-03-01', 1, 1, 0, 'K-DUP')$s$);
select pg_temp.expect_rejected('same key twice in one portfolio',
  $s$insert into public.transactions (portfolio_id, asset_id, type, date, quantity, price, fee, source_key)
     values ('00000000-0000-0000-0000-00000b2000a1', '00000000-0000-0000-0000-00000b2000f1', 'BUY', '2026-03-01', 1, 1, 0, 'K-DUP')$s$, '23505');
select pg_temp.expect_accepted('same key in a different portfolio',
  $s$insert into public.transactions (portfolio_id, asset_id, type, date, quantity, price, fee, source_key)
     values ('00000000-0000-0000-0000-00000b2000a2', '00000000-0000-0000-0000-00000b2000f1', 'BUY', '2026-03-01', 1, 1, 0, 'K-DUP')$s$);
select pg_temp.expect_rejected('blank key',
  $s$insert into public.transactions (portfolio_id, asset_id, type, date, quantity, price, fee, source_key)
     values ('00000000-0000-0000-0000-00000b2000a1', '00000000-0000-0000-0000-00000b2000f1', 'BUY', '2026-03-01', 1, 1, 0, '  ')$s$, '23514');
select pg_temp.expect_accepted('many unkeyed identical rows (genuine twins, CSV, manual)',
  $s$insert into public.transactions (portfolio_id, asset_id, type, date, quantity, price, fee)
     select '00000000-0000-0000-0000-00000b2000a1', '00000000-0000-0000-0000-00000b2000f1', 'BUY', '2026-03-01', 1, 1, 0 from generate_series(1, 3)$s$);

insert into public.transactions (id, portfolio_id, asset_id, type, date, quantity, price, fee, notes)
values ('00000000-0000-0000-0000-00000b2000c1', '00000000-0000-0000-0000-00000b2000a1', '00000000-0000-0000-0000-00000b2000f1', 'BUY', '2026-03-01', 1, 1, 0, 'wo');
select pg_temp.expect_accepted('set key on an unkeyed row (adoption)',
  $s$update public.transactions set source_key = 'K-WO' where id = '00000000-0000-0000-0000-00000b2000c1'$s$);
select pg_temp.expect_rejected('change an existing key',
  $s$update public.transactions set source_key = 'K-OTHER' where id = '00000000-0000-0000-0000-00000b2000c1'$s$, '23514');
select pg_temp.expect_rejected('remove an existing key',
  $s$update public.transactions set source_key = null where id = '00000000-0000-0000-0000-00000b2000c1'$s$, '23514');
select pg_temp.expect_accepted('notes-only edit on a keyed row (existing notes editing)',
  $s$update public.transactions set notes = 'edited' where id = '00000000-0000-0000-0000-00000b2000c1'$s$);
select pg_temp.expect_accepted('delete a keyed row (existing safety-checked delete)',
  $s$delete from public.transactions where id = '00000000-0000-0000-0000-00000b2000c1'$s$);

-- ---------------------------------------------------------------- 3. portfolio identity columns
select pg_temp.expect_rejected('broker_account_ref without broker prefix',
  $s$update public.portfolios set broker_account_ref = 'U123' where id = '00000000-0000-0000-0000-00000b2000a1'$s$, '23514');
select pg_temp.expect_accepted('valid broker_account_ref + baseline',
  $s$update public.portfolios set broker_account_ref = 'IBKR:ALIAS-1', ingest_baseline = '2026-09-23' where id = '00000000-0000-0000-0000-00000b2000a1'$s$);
select pg_temp.expect_rejected('same broker account on two of one user''s portfolios',
  $s$update public.portfolios set broker_account_ref = 'IBKR:ALIAS-1' where id = '00000000-0000-0000-0000-00000b2000a2'$s$, '23505');
select pg_temp.expect_accepted('same ref for a different user',
  $s$update public.portfolios set broker_account_ref = 'IBKR:ALIAS-1' where id = '00000000-0000-0000-0000-00000b2000b1'$s$);

-- ---------------------------------------------------------------- 4. ingest_commit: ownership
select pg_temp.expect_rejected('commit rows into another user''s portfolio',
  format($s$select * from public.ingest_commit('00000000-0000-0000-0000-00000b200002', %L::jsonb)$s$,
         jsonb_build_array(pg_temp.r('00000000-0000-0000-0000-00000b2000a1', 'K-OWN-1', 1, '2026-12-16T12:00:00.000Z'))), '42501');
select pg_temp.expect_rejected('commit mixing own and foreign portfolios',
  format($s$select * from public.ingest_commit('00000000-0000-0000-0000-00000b200001', %L::jsonb)$s$,
         jsonb_build_array(pg_temp.r('00000000-0000-0000-0000-00000b2000a1', 'K-OWN-2', 1, '2026-12-16T12:00:00.000Z'),
                           pg_temp.r('00000000-0000-0000-0000-00000b2000b1', 'K-OWN-3', 1, '2026-12-16T12:00:00.001Z'))), '42501');
insert into public.transactions (id, portfolio_id, asset_id, type, date, quantity, price, fee, cash_value, cash_ccy)
values ('00000000-0000-0000-0000-00000b2000c2', '00000000-0000-0000-0000-00000b2000b1', '00000000-0000-0000-0000-00000b2000f1', 'BUY', '2026-03-02', 1, 1.25, 0, 1.25, 'GBP');
select pg_temp.expect_rejected('adopt a row in another user''s portfolio',
  $s$select * from public.ingest_commit('00000000-0000-0000-0000-00000b200001', '[]'::jsonb,
     '[{"transaction_id":"00000000-0000-0000-0000-00000b2000c2","source_key":"K-STEAL","expected":{}}]'::jsonb)$s$, '42501');
select pg_temp.expect_rejected('null user id',
  $s$select * from public.ingest_commit(null, '[]'::jsonb)$s$, '22023');
select pg_temp.expect_rejected('rows not an array',
  $s$select * from public.ingest_commit('00000000-0000-0000-0000-00000b200001', '{}'::jsonb)$s$, '22023');
select pg_temp.expect_rejected('a row without created_at (no silent default)',
  format($s$select * from public.ingest_commit('00000000-0000-0000-0000-00000b200001', %L::jsonb)$s$,
         jsonb_build_array(pg_temp.r('00000000-0000-0000-0000-00000b2000a1', 'K-NOCREATED-1', 1, '2026-12-16T12:00:00.000Z'),
                           pg_temp.r('00000000-0000-0000-0000-00000b2000a1', 'K-NOCREATED-2', 1, '2026-12-16T12:00:00.001Z') - 'created_at')), '22023');
select pg_temp.expect_rejected('a row with created_at null',
  format($s$select * from public.ingest_commit('00000000-0000-0000-0000-00000b200001', %L::jsonb)$s$,
         jsonb_build_array(pg_temp.r('00000000-0000-0000-0000-00000b2000a1', 'K-NOCREATED-3', 1, '2026-12-16T12:00:00.000Z') || '{"created_at": null}'::jsonb)), '22023');
do $$ begin
  perform pg_temp.check('nothing written by the refused calls',
    not exists (select 1 from public.transactions where source_key like 'K-OWN-%' or source_key = 'K-STEAL' or source_key like 'K-NOCREATED-%'));
end $$;

-- ---------------------------------------------------------------- 5. ingest_commit: success, keys, adoption, stale plan
do $$
declare n int;
begin
  select count(*) into n from public.ingest_commit('00000000-0000-0000-0000-00000b200001',
    jsonb_build_array(pg_temp.r('00000000-0000-0000-0000-00000b2000a2', 'K-1', 10, '2026-12-16T12:00:00.000Z'),
                      pg_temp.r('00000000-0000-0000-0000-00000b2000a2', 'K-2', 10, '2026-12-16T12:00:00.001Z'),
                      pg_temp.r('00000000-0000-0000-0000-00000b2000a2', null, 10, '2026-12-16T12:00:00.002Z')));
  perform pg_temp.check('commit returns the 3 inserted rows (2 keyed, 1 unkeyed)', n = 3);
  perform pg_temp.check('stored rows keep the supplied created_at order (1 ms apart)',
    (select array_agg(extract(milliseconds from created_at)::int order by created_at)
       from public.transactions where portfolio_id = '00000000-0000-0000-0000-00000b2000a2' and notes = 'b2 check') = array[0, 1, 2]);
end $$;

select pg_temp.expect_rejected('re-commit an existing key (retry after success)',
  format($s$select * from public.ingest_commit('00000000-0000-0000-0000-00000b200001', %L::jsonb)$s$,
         jsonb_build_array(pg_temp.r('00000000-0000-0000-0000-00000b2000a2', 'K-NEW', 1, '2026-12-16T13:00:00.000Z'),
                           pg_temp.r('00000000-0000-0000-0000-00000b2000a2', 'K-1', 10, '2026-12-16T13:00:00.001Z'))), 'HH409');
do $$ begin
  perform pg_temp.check('all-or-nothing: K-NEW not written when K-1 already existed',
    not exists (select 1 from public.transactions where source_key = 'K-NEW'));
end $$;

select pg_temp.expect_rejected('a later row fails a table constraint (invalid cash_ccy)',
  format($s$select * from public.ingest_commit('00000000-0000-0000-0000-00000b200001', %L::jsonb)$s$,
         jsonb_build_array(pg_temp.r('00000000-0000-0000-0000-00000b2000a2', 'K-AON-1', 1, '2026-12-16T14:00:00.000Z'),
                           pg_temp.r('00000000-0000-0000-0000-00000b2000a2', 'K-AON-2', 1, '2026-12-16T14:00:00.001Z') || '{"cash_ccy":"XXX"}'::jsonb)), '23514');
do $$ begin
  perform pg_temp.check('all-or-nothing: K-AON-1 not written when K-AON-2 failed',
    not exists (select 1 from public.transactions where source_key like 'K-AON-%'));
end $$;

-- Adoption: an unkeyed existing row receives a key only if unchanged since preview.
insert into public.transactions (id, portfolio_id, asset_id, type, date, quantity, price, fee, cash_value, cash_ccy, notes)
values ('00000000-0000-0000-0000-00000b2000c3', '00000000-0000-0000-0000-00000b2000a1', '00000000-0000-0000-0000-00000b2000f1', 'BUY', '2026-03-02', 4, 1.25, 0, 5, 'GBP', 'legacy');
select pg_temp.expect_rejected('adoption whose expected values no longer match',
  $s$select * from public.ingest_commit('00000000-0000-0000-0000-00000b200001', '[]'::jsonb,
     '[{"transaction_id":"00000000-0000-0000-0000-00000b2000c3","source_key":"K-ADOPT","expected":{"portfolio_id":"00000000-0000-0000-0000-00000b2000a1","asset_id":"00000000-0000-0000-0000-00000b2000f1","type":"BUY","date":"2026-03-02","quantity":4,"price":1.26,"fee":0,"cash_value":5}}]'::jsonb)$s$, 'HH409');
select pg_temp.expect_accepted('adoption with matching expected values',
  $s$select * from public.ingest_commit('00000000-0000-0000-0000-00000b200001', '[]'::jsonb,
     '[{"transaction_id":"00000000-0000-0000-0000-00000b2000c3","source_key":"K-ADOPT","expected":{"portfolio_id":"00000000-0000-0000-0000-00000b2000a1","asset_id":"00000000-0000-0000-0000-00000b2000f1","type":"BUY","date":"2026-03-02","quantity":4,"price":1.25,"fee":0,"cash_value":5}}]'::jsonb)$s$);
select pg_temp.expect_rejected('adopting an already-keyed row',
  $s$select * from public.ingest_commit('00000000-0000-0000-0000-00000b200001', '[]'::jsonb,
     '[{"transaction_id":"00000000-0000-0000-0000-00000b2000c3","source_key":"K-ADOPT-2","expected":{"portfolio_id":"00000000-0000-0000-0000-00000b2000a1","asset_id":"00000000-0000-0000-0000-00000b2000f1","type":"BUY","date":"2026-03-02","quantity":4,"price":1.25,"fee":0,"cash_value":5}}]'::jsonb)$s$, 'HH409');
do $$ begin
  perform pg_temp.check('adoption changed only source_key',
    (select (source_key, quantity, price, fee, cash_value, notes, type) = ('K-ADOPT'::text, 4::numeric, 1.25::numeric, 0::numeric, 5::numeric, 'legacy'::text, 'BUY'::text)
       from public.transactions where id = '00000000-0000-0000-0000-00000b2000c3'));
end $$;

-- Duplicate picture: the count of identical existing rows must be what the caller saw.
select pg_temp.expect_rejected('identical row appeared since preview (caller saw 0, now 1)',
  format($s$select * from public.ingest_commit('00000000-0000-0000-0000-00000b200001', %L::jsonb, '[]'::jsonb, '[0]'::jsonb)$s$,
         jsonb_build_array(pg_temp.r('00000000-0000-0000-0000-00000b2000a2', null, 10, '2026-12-16T15:00:00.000Z'))), 'HH409');
-- (a2 already holds K-1 and K-2 and one unkeyed row with these values, so 3 identical rows exist)
select pg_temp.expect_accepted('identical rows unchanged since preview (caller saw 3, acknowledged)',
  format($s$select * from public.ingest_commit('00000000-0000-0000-0000-00000b200001', %L::jsonb, '[]'::jsonb, '[3]'::jsonb)$s$,
         jsonb_build_array(pg_temp.r('00000000-0000-0000-0000-00000b2000a2', null, 10, '2026-12-16T15:00:00.000Z'))));

-- Run record updated in the same transaction; only an open run of this user.
-- (Batch 3b: a run names its portfolios and must have a recorded covered
-- period to reach a successful status; see the 3b checks for both rules.)
insert into public.import_runs (id, user_id, broker, origin, portfolio_ids,
                                coverage_from, coverage_to, complete_through, coverage_source, plan_fingerprint) values
  ('00000000-0000-0000-0000-00000b2000e1', '00000000-0000-0000-0000-00000b200001', 'IBKR', 'manual',
   '{00000000-0000-0000-0000-00000b2000a2}', '2026-12-01', '2026-12-16', '2026-12-16', 'user_stated', 'fp'),
  ('00000000-0000-0000-0000-00000b2000e2', '00000000-0000-0000-0000-00000b200002', 'IBKR', 'manual',
   '{00000000-0000-0000-0000-00000b2000a2}', '2026-12-01', '2026-12-16', '2026-12-16', 'user_stated', 'fp'),
  -- (Step 5: was 'automated'; an automated run now commits only with the
  -- automation guard, checked in automation-commit-guard.check.sql. This
  -- check is about the nothing_new status, so it uses a manual run.)
  ('00000000-0000-0000-0000-00000b2000e3', '00000000-0000-0000-0000-00000b200001', 'T212', 'manual',
   '{}', '2026-12-01', '2026-12-16', '2026-12-16', 'broker_request', 'fp');
select pg_temp.expect_rejected('commit against another user''s run',
  format($s$select * from public.ingest_commit('00000000-0000-0000-0000-00000b200001', %L::jsonb, '[]'::jsonb, null, '00000000-0000-0000-0000-00000b2000e2')$s$,
         jsonb_build_array(pg_temp.r('00000000-0000-0000-0000-00000b2000a2', 'K-RUN-X', 1, '2026-12-16T16:00:00.000Z'))), '42501');
do $$ begin
  perform pg_temp.check('refused run commit wrote no rows', not exists (select 1 from public.transactions where source_key = 'K-RUN-X'));
  perform count(*) from public.ingest_commit('00000000-0000-0000-0000-00000b200001',
    jsonb_build_array(pg_temp.r('00000000-0000-0000-0000-00000b2000a2', 'K-RUN-1', 1, '2026-12-16T16:00:00.000Z')),
    '[]'::jsonb, null, '00000000-0000-0000-0000-00000b2000e1');
  perform pg_temp.check('run marked committed with counts',
    (select status = 'committed' and counts = '{"inserted": 1, "adopted": 0}'::jsonb from public.import_runs where id = '00000000-0000-0000-0000-00000b2000e1'));
  perform count(*) from public.ingest_commit('00000000-0000-0000-0000-00000b200001', '[]'::jsonb, '[]'::jsonb, null, '00000000-0000-0000-0000-00000b2000e3');
  perform pg_temp.check('empty commit marks run nothing_new',
    (select status = 'nothing_new' from public.import_runs where id = '00000000-0000-0000-0000-00000b2000e3'));
end $$;
select pg_temp.expect_rejected('a run can be committed only once',
  format($s$select * from public.ingest_commit('00000000-0000-0000-0000-00000b200001', %L::jsonb, '[]'::jsonb, null, '00000000-0000-0000-0000-00000b2000e1')$s$,
         jsonb_build_array(pg_temp.r('00000000-0000-0000-0000-00000b2000a2', 'K-RUN-2', 1, '2026-12-16T16:00:00.001Z'))), '42501');

-- ---------------------------------------------------------------- 6. date and numeric precision
-- The SAME JSON rows are written by (a) the existing import write path — a
-- PostgREST-style INSERT of the route's columns from a JSON array — and (b)
-- ingest_commit. Every stored value must be identical, including numeric
-- scale (compared as text). Rows: every existing transaction's values
-- (copied, read-only) plus JavaScript-number edge cases.
create temp table b2_payload as
select n, jsonb_build_object(
    'asset_id', t.asset_id, 'type', t.type,
    'date', to_char(t.date at time zone 'UTC', 'YYYY-MM-DD'),
    'created_at', to_char(t.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'quantity', t.quantity, 'price', t.price, 'fee', t.fee, 'cash_value', t.cash_value,
    'cash_ccy', t.cash_ccy, 'settle_value', t.settle_value, 'settle_ccy', t.settle_ccy,
    'cash_fx_to_portfolio', t.cash_fx_to_portfolio, 'notes', t.notes, 'split_factor', t.split_factor) as j
from (select row_number() over (order by id) as n, * from public.transactions
       where type is distinct from 'BAL' and portfolio_id not in (
         select id from public.portfolios where name like 'ZZ B2 CHECK%')) t;
insert into b2_payload
select 100000 + e.n, jsonb_build_object(
    'asset_id', '00000000-0000-0000-0000-00000b2000f1', 'type', 'OTR', 'date', '2026-07-01',
    'created_at', '2026-12-16T17:00:00.123Z', 'quantity', 1, 'price', 0, 'fee', 0,
    'cash_ccy', 'GBP', 'settle_ccy', 'GBP', 'notes', 'edge') || e.v::jsonb
from (values (1, '{"cash_value": 0.30000000000000004}'), (2, '{"cash_value": 1e-7, "cash_fx_to_portfolio": 1e-7}'),
             (3, '{"cash_value": 1.5e21}'), (4, '{"cash_value": -0}'), (5, '{"cash_value": 123456789.12345679}'),
             (6, '{"cash_value": -341.19000000000005}'), (7, '{"quantity": 0.12345678, "cash_value": 12.5}'),
             (8, '{"cash_value": null, "settle_value": 1.10}')) e(n, v);

do $$
declare
  v_total int;
  v_diff int;
  v_orig_diff int;
begin
  -- (a) existing write path: PostgREST inserts the listed columns from a JSON array.
  insert into public.transactions (portfolio_id, asset_id, type, date, created_at, quantity, price, fee, cash_value, cash_ccy,
                                   settle_value, settle_ccy, cash_fx_to_portfolio, notes, split_factor, source_key)
  select r.portfolio_id, r.asset_id, r.type, r.date, r.created_at, r.quantity, r.price, r.fee, r.cash_value, r.cash_ccy,
         r.settle_value, r.settle_ccy, r.cash_fx_to_portfolio, r.notes, r.split_factor, r.source_key
    from json_populate_recordset(null::public.transactions,
           (select json_agg(j || jsonb_build_object('portfolio_id', '00000000-0000-0000-0000-00000b2000a3', 'source_key', 'P-' || n) order by n) from b2_payload)) r;

  -- (b) ingest_commit with the identical rows.
  perform count(*) from public.ingest_commit('00000000-0000-0000-0000-00000b200001',
    (select jsonb_agg(j || jsonb_build_object('portfolio_id', '00000000-0000-0000-0000-00000b2000a1', 'source_key', 'C-' || n) order by n) from b2_payload));

  select count(*) into v_total from b2_payload;
  select count(*) into v_diff
    from b2_payload p
    join public.transactions a on a.portfolio_id = '00000000-0000-0000-0000-00000b2000a3' and a.source_key = 'P-' || p.n
    join public.transactions b on b.portfolio_id = '00000000-0000-0000-0000-00000b2000a1' and b.source_key = 'C-' || p.n
   where (a.asset_id, a.type, a.date, a.created_at, a.notes, a.cash_ccy, a.settle_ccy)
         is distinct from (b.asset_id, b.type, b.date, b.created_at, b.notes, b.cash_ccy, b.settle_ccy)
      or (a.quantity::text, a.price::text, a.fee::text, a.cash_value::text, a.settle_value::text, a.cash_fx_to_portfolio::text, a.split_factor::text)
         is distinct from (b.quantity::text, b.price::text, b.fee::text, b.cash_value::text, b.settle_value::text, b.cash_fx_to_portfolio::text, b.split_factor::text);
  perform pg_temp.check(format('both write paths store identical values for all %s rows (dates, timestamps, numeric value and scale)', v_total),
    v_diff = 0 and (select count(*) from public.transactions where source_key like 'C-%' and portfolio_id = '00000000-0000-0000-0000-00000b2000a1') = v_total);

  -- And the commit path reproduces every existing transaction's own stored values exactly.
  select count(*) into v_orig_diff
    from (select row_number() over (order by id) as n, * from public.transactions
           where type is distinct from 'BAL' and portfolio_id not in (select id from public.portfolios where name like 'ZZ B2 CHECK%')) o
    join public.transactions b on b.portfolio_id = '00000000-0000-0000-0000-00000b2000a1' and b.source_key = 'C-' || o.n
   where (o.quantity::text, o.price::text, o.fee::text, o.cash_value::text, o.settle_value::text, o.cash_fx_to_portfolio::text,
          o.split_factor::text, o.date, o.created_at, o.type, o.notes, o.asset_id)
         is distinct from
         (b.quantity::text, b.price::text, b.fee::text, b.cash_value::text, b.settle_value::text, b.cash_fx_to_portfolio::text,
          b.split_factor::text, b.date, b.created_at, b.type, b.notes, b.asset_id);
  perform pg_temp.check('commit path reproduces every existing transaction''s stored values exactly', v_orig_diff = 0);
end $$;

select 'BROKER INGESTION FOUNDATION DB CHECKS PASSED' as result;
rollback;
