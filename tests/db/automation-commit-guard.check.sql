-- Database checks for broker ingestion step 4, Step 5
-- (supabase/migrations/20261222090000_automation_commit_guard.sql).
--
-- LOCAL DEV DATABASE ONLY. Never run against PROD. Everything runs inside one
-- transaction that ALWAYS rolls back: throwaway auth users, portfolios, an
-- asset, transactions, runs and decisions are created and discarded. Existing
-- rows are only read (to show what does and does not change a fingerprint).
-- Concurrency (two sessions) is checked separately:
-- tests/db/automation-commit-guard-concurrency.check.sh.
--
-- Run:
--   docker exec -i supabase_db_holdingshub psql -U postgres -v ON_ERROR_STOP=1 \
--     < tests/db/automation-commit-guard.check.sql
-- Prints "AUTOMATION COMMIT GUARD DB CHECKS PASSED"; any failed check raises an error.

begin;

-- U owns P1, P2 (the "IBKR" scope) and P3 (not broker-linked); V owns PV.
insert into auth.users (id, aud, role, email) values
  ('00000000-0000-0000-0000-0000000a5001', 'authenticated', 'authenticated', 's5-check-owner-u@example.invalid'),
  ('00000000-0000-0000-0000-0000000a5002', 'authenticated', 'authenticated', 's5-check-owner-v@example.invalid');
insert into public.portfolios (id, name, base_currency, user_id, import_name, broker_account_ref) values
  ('00000000-0000-0000-0000-0000000a50a1', 'ZZ S5 P1', 'GBP', '00000000-0000-0000-0000-0000000a5001', 'ZZ S5 P1', 'IBKR:ZZS5A'),
  ('00000000-0000-0000-0000-0000000a50a2', 'ZZ S5 P2', 'GBP', '00000000-0000-0000-0000-0000000a5001', 'ZZ S5 P2', 'IBKR:ZZS5B'),
  ('00000000-0000-0000-0000-0000000a50a3', 'ZZ S5 P3', 'GBP', '00000000-0000-0000-0000-0000000a5001', null, null),
  ('00000000-0000-0000-0000-0000000a50b1', 'ZZ S5 PV', 'GBP', '00000000-0000-0000-0000-0000000a5002', null, null);
insert into public.assets (id, ticker, name, currency) values
  ('00000000-0000-0000-0000-0000000a50f1', 'ZZS5A', 'S5 check asset', 'GBP'),
  ('00000000-0000-0000-0000-0000000a50f2', 'ZZS5B', 'S5 check asset 2', 'USD');
insert into public.transactions (id, portfolio_id, asset_id, type, date, quantity, price, fee, cash_value, cash_ccy, notes) values
  ('00000000-0000-0000-0000-0000000a50c1', '00000000-0000-0000-0000-0000000a50a1', '00000000-0000-0000-0000-0000000a50f1', 'BUY', '2026-03-01', 4, 1, 0, -4, 'GBP', 'legacy'),
  ('00000000-0000-0000-0000-0000000a50c2', '00000000-0000-0000-0000-0000000a50a2', '00000000-0000-0000-0000-0000000a50f1', 'BUY', '2026-03-01', 5, 1, 0, -5, 'GBP', 'legacy'),
  ('00000000-0000-0000-0000-0000000a50c3', '00000000-0000-0000-0000-0000000a50a3', '00000000-0000-0000-0000-0000000a50f1', 'BUY', '2026-03-01', 6, 1, 0, -6, 'GBP', 'legacy'),
  ('00000000-0000-0000-0000-0000000a50c4', '00000000-0000-0000-0000-0000000a50b1', '00000000-0000-0000-0000-0000000a50f1', 'BUY', '2026-03-01', 7, 1, 0, -7, 'GBP', 'legacy');

create or replace function pg_temp.must_fail(p_name text, p_sql text, p_errcode text default null, p_text text default null) returns void language plpgsql as $$
begin
  begin
    execute p_sql;
  exception when others then
    if p_errcode is not null and sqlstate <> p_errcode then
      raise exception 'CHECK FAILED (%): failed with % (%), expected %', p_name, sqlstate, sqlerrm, p_errcode;
    end if;
    if p_text is not null and position(p_text in sqlerrm) = 0 then
      raise exception 'CHECK FAILED (%): message "%" does not contain "%"', p_name, sqlerrm, p_text;
    end if;
    raise notice 'ok (refused): % [%]', p_name, sqlstate;
    return;
  end;
  raise exception 'CHECK FAILED (%): the statement was accepted', p_name;
end $$;
create or replace function pg_temp.must(p_name text, p_ok boolean) returns void language plpgsql as $$
begin
  if p_ok is distinct from true then raise exception 'CHECK FAILED (%)', p_name; end if;
  raise notice 'ok: %', p_name;
end $$;
-- The scope fingerprint (U; P1, P2).
create or replace function pg_temp.fp() returns text language sql as $$
  select public.ledger_fingerprint('00000000-0000-0000-0000-0000000a5001',
    '{00000000-0000-0000-0000-0000000a50a1,00000000-0000-0000-0000-0000000a50a2}')->>'sha256' $$;
-- A started run of U over P1, P2.
create or replace function pg_temp.new_run(p_id uuid, p_origin text) returns void language sql as $$
  insert into public.import_runs (id, user_id, broker, origin, portfolio_ids, status, coverage_from, coverage_to, complete_through, coverage_source, plan_fingerprint)
  values (p_id, '00000000-0000-0000-0000-0000000a5001', 'IBKR', p_origin,
          '{00000000-0000-0000-0000-0000000a50a1,00000000-0000-0000-0000-0000000a50a2}', 'started',
          '2026-03-01', '2026-03-31', '2026-03-31', 'report_metadata', 'synthetic') $$;
-- ingest_commit of one new row into P1 for a run, with an optional guard.
create or replace function pg_temp.commit_sql(p_run uuid, p_key text, p_guard text) returns text language sql as $$
  select format($q$select count(*) from public.ingest_commit(
      '00000000-0000-0000-0000-0000000a5001',
      '[{"portfolio_id":"00000000-0000-0000-0000-0000000a50a1","asset_id":"00000000-0000-0000-0000-0000000a50f1","type":"BUY","date":"2026-03-02","quantity":1,"price":1,"fee":0,"cash_value":-1,"cash_ccy":"GBP","notes":"s5","created_at":"2026-12-22T12:00:00.000Z","source_key":"%s"}]'::jsonb,
      '[]'::jsonb, null, %L::uuid, null %s)$q$, p_key, p_run, coalesce(', ' || p_guard, '')) $$;
create or replace function pg_temp.guard(p_head text, p_fp text) returns text language sql as $$
  select format('p_automation => %L::jsonb', jsonb_build_object('decision_head', p_head::uuid, 'ledger_fingerprint', p_fp)::text) $$;

-- ---------------------------------------------------------------- access
select pg_temp.must('ledger_fingerprint: service role only',
  has_function_privilege('service_role', 'public.ledger_fingerprint(uuid,uuid[])', 'execute')
  and not has_function_privilege('authenticated', 'public.ledger_fingerprint(uuid,uuid[])', 'execute')
  and not has_function_privilege('anon', 'public.ledger_fingerprint(uuid,uuid[])', 'execute'));
select pg_temp.must('ingest_commit (7 arguments): service role only',
  has_function_privilege('service_role', 'public.ingest_commit(uuid,jsonb,jsonb,jsonb,uuid,jsonb,jsonb)', 'execute')
  and not has_function_privilege('authenticated', 'public.ingest_commit(uuid,jsonb,jsonb,jsonb,uuid,jsonb,jsonb)', 'execute')
  and not has_function_privilege('anon', 'public.ingest_commit(uuid,jsonb,jsonb,jsonb,uuid,jsonb,jsonb)', 'execute'));
select pg_temp.must('exactly one ingest_commit (the old signature is gone)',
  (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'ingest_commit') = 1);
select pg_temp.must('ledger_fingerprint is read-only (STABLE)',
  (select provolatile from pg_proc where oid = 'public.ledger_fingerprint(uuid,uuid[])'::regprocedure) = 's');
select pg_temp.must('owner-lock trigger fires before the chain check',
  (select array_agg(tgname order by tgname) from pg_trigger where tgrelid = 'public.automation_decisions'::regclass and not tgisinternal
     and tgtype & 2 = 2 and tgtype & 4 = 4) = array['automation_decisions_a_owner_lock', 'automation_decisions_chain']::name[]);
set local role authenticated;
select pg_temp.must_fail('authenticated cannot call ledger_fingerprint',
  $q$select public.ledger_fingerprint('00000000-0000-0000-0000-0000000a5001', '{00000000-0000-0000-0000-0000000a50a1}')$q$, '42501');
reset role;
set local role anon;
select pg_temp.must_fail('anon cannot call ledger_fingerprint',
  $q$select public.ledger_fingerprint('00000000-0000-0000-0000-0000000a5001', '{00000000-0000-0000-0000-0000000a50a1}')$q$, '42501');
reset role;

-- ---------------------------------------------------------------- fingerprint: ownership and arguments
select pg_temp.must_fail('another owner''s portfolio is refused',
  $q$select public.ledger_fingerprint('00000000-0000-0000-0000-0000000a5001', '{00000000-0000-0000-0000-0000000a50a1,00000000-0000-0000-0000-0000000a50b1}')$q$, '42501');
select pg_temp.must_fail('unknown portfolio is refused',
  $q$select public.ledger_fingerprint('00000000-0000-0000-0000-0000000a5001', '{00000000-0000-0000-0000-0000000a59a9}')$q$, '42501');
select pg_temp.must_fail('no portfolios is refused',
  $q$select public.ledger_fingerprint('00000000-0000-0000-0000-0000000a5001', '{}')$q$, '22023');
select pg_temp.must_fail('a null portfolio is refused',
  $q$select public.ledger_fingerprint('00000000-0000-0000-0000-0000000a5001', array[null]::uuid[])$q$, '22023');
select pg_temp.must_fail('no user is refused',
  $q$select public.ledger_fingerprint(null, '{00000000-0000-0000-0000-0000000a50a1}')$q$, '22023');

-- ---------------------------------------------------------------- fingerprint: what it covers
create temp table fps (step text primary key, sha text);
insert into fps values ('base', pg_temp.fp());
select pg_temp.must('deterministic; order and duplicates of the ids do not matter',
  pg_temp.fp() = (select fps.sha from fps where step = 'base')
  and (public.ledger_fingerprint('00000000-0000-0000-0000-0000000a5001',
        '{00000000-0000-0000-0000-0000000a50a2,00000000-0000-0000-0000-0000000a50a1,00000000-0000-0000-0000-0000000a50a2}')->>'sha256')
      = (select fps.sha from fps where step = 'base'));
select pg_temp.must('counts: 2 scope + 0 other linked portfolios, 2 transactions',
  (public.ledger_fingerprint('00000000-0000-0000-0000-0000000a5001',
     '{00000000-0000-0000-0000-0000000a50a1,00000000-0000-0000-0000-0000000a50a2}') @> '{"transactions": 2, "transfers": 0, "version": 1}'::jsonb));

-- Each change below must alter the scope fingerprint; each is undone with a savepoint.
create or replace function pg_temp.changes(p_name text, p_sql text, p_expect boolean) returns void language plpgsql as $$
declare v_before text := pg_temp.fp(); v_after text;
begin
  execute p_sql;
  v_after := pg_temp.fp();
  if (v_after <> v_before) is distinct from p_expect then
    raise exception 'CHECK FAILED (fingerprint %: %)', case when p_expect then 'unchanged by' else 'changed by' end, p_name;
  end if;
  raise notice 'ok: fingerprint % by %', case when p_expect then 'changes' else 'unchanged' end, p_name;
end $$;

savepoint s; select pg_temp.changes('a new scope transaction', $q$insert into public.transactions (portfolio_id, asset_id, type, date, quantity, price, fee) values ('00000000-0000-0000-0000-0000000a50a2','00000000-0000-0000-0000-0000000a50f1','BUY','2026-03-05',1,1,0)$q$, true); rollback to s;
savepoint s; select pg_temp.changes('an edit of a scope transaction', $q$update public.transactions set fee = 0.01 where id = '00000000-0000-0000-0000-0000000a50c1'$q$, true); rollback to s;
savepoint s; select pg_temp.changes('an edit of notes only', $q$update public.transactions set notes = 'edited' where id = '00000000-0000-0000-0000-0000000a50c2'$q$, true); rollback to s;
savepoint s; select pg_temp.changes('a delete of a scope transaction', $q$delete from public.transactions where id = '00000000-0000-0000-0000-0000000a50c2'$q$, true); rollback to s;
savepoint s; select pg_temp.changes('a new transfer linked to a scope transaction', $q$insert into public.transfers (status, out_transaction_id, asset_id, quantity, native_cost, native_ccy) values ('external_out','00000000-0000-0000-0000-0000000a50c1','00000000-0000-0000-0000-0000000a50f1',4,4,'GBP')$q$, true); rollback to s;
savepoint s; select pg_temp.changes('a change to a linked transfer',
  $q$insert into public.transfers (id, status, out_transaction_id, asset_id, quantity, native_cost, native_ccy) values ('00000000-0000-0000-0000-0000000a50e1','external_out','00000000-0000-0000-0000-0000000a50c1','00000000-0000-0000-0000-0000000a50f1',4,4,'GBP')$q$, true);
  select pg_temp.changes('... then its quantity edited', $q$update public.transfers set quantity = 3 where id = '00000000-0000-0000-0000-0000000a50e1'$q$, true); rollback to s;
savepoint s; select pg_temp.changes('an asset price multiplier', $q$update public.assets set price_multiplier = 0.01 where id = '00000000-0000-0000-0000-0000000a50f2'$q$, true); rollback to s;
savepoint s; select pg_temp.changes('an asset currency', $q$update public.assets set currency = 'EUR' where id = '00000000-0000-0000-0000-0000000a50f2'$q$, true); rollback to s;
savepoint s; select pg_temp.changes('an asset resolved ticker', $q$update public.assets set resolved_ticker = 'ZZS5B.L' where id = '00000000-0000-0000-0000-0000000a50f2'$q$, true); rollback to s;
savepoint s; select pg_temp.changes('an asset status', $q$update public.assets set status = 'delisted', delisted_at = now() where id = '00000000-0000-0000-0000-0000000a50f2'$q$, true); rollback to s;
savepoint s; select pg_temp.changes('a new asset', $q$insert into public.assets (ticker, name, currency) values ('ZZS5NEW','S5 new','GBP')$q$, true); rollback to s;
savepoint s; select pg_temp.changes('a new alias', $q$insert into public.asset_aliases (alias, asset_id) values ('ZZS5ALIAS','00000000-0000-0000-0000-0000000a50f2')$q$, true); rollback to s;
savepoint s; select pg_temp.changes('a scope portfolio''s base currency', $q$update public.portfolios set base_currency = 'USD' where id = '00000000-0000-0000-0000-0000000a50a1'$q$, true); rollback to s;
savepoint s; select pg_temp.changes('another portfolio of the owner becoming broker-linked', $q$update public.portfolios set broker_account_ref = 'IBKR:ZZS5C' where id = '00000000-0000-0000-0000-0000000a50a3'$q$, true); rollback to s;
-- Outside the accounting inputs: must NOT change it.
savepoint s; select pg_temp.changes('a transaction in the owner''s unlinked portfolio', $q$insert into public.transactions (portfolio_id, asset_id, type, date, quantity, price, fee) values ('00000000-0000-0000-0000-0000000a50a3','00000000-0000-0000-0000-0000000a50f1','BUY','2026-03-05',1,1,0)$q$, false); rollback to s;
savepoint s; select pg_temp.changes('another owner''s transaction', $q$update public.transactions set fee = 1 where id = '00000000-0000-0000-0000-0000000a50c4'$q$, false); rollback to s;
savepoint s; select pg_temp.changes('another owner''s portfolio', $q$update public.portfolios set base_currency = 'USD' where id = '00000000-0000-0000-0000-0000000a50b1'$q$, false); rollback to s;
savepoint s; select pg_temp.changes('an asset logo / domain', $q$update public.assets set logo_url = 'x', domain = 'example.invalid' where id = '00000000-0000-0000-0000-0000000a50f1'$q$, false); rollback to s;
savepoint s; select pg_temp.changes('price-resolution bookkeeping', $q$update public.assets set resolution_attempted_at = now(), last_failed_resolved_ticker = 'X' where id = '00000000-0000-0000-0000-0000000a50f1'$q$, false); rollback to s;
savepoint s; select pg_temp.changes('an FX rates row', $q$insert into public.fx_rates (date, quotes) values ('1999-01-01', '{"USD": 1}'::jsonb)$q$, false); rollback to s;

-- ---------------------------------------------------------------- ingest_commit: who must carry the guard
select pg_temp.new_run('00000000-0000-0000-0000-0000000a5101', 'manual');
select pg_temp.must_fail('a manual run with a guard is refused',
  pg_temp.commit_sql('00000000-0000-0000-0000-0000000a5101', 'zz:s5:m0', pg_temp.guard(null, pg_temp.fp())), '42501', 'only an automated run');
select pg_temp.must('manual run without a guard commits exactly as before',
  (select count(*) from public.ingest_commit('00000000-0000-0000-0000-0000000a5001',
     '[{"portfolio_id":"00000000-0000-0000-0000-0000000a50a1","asset_id":"00000000-0000-0000-0000-0000000a50f1","type":"BUY","date":"2026-03-02","quantity":1,"price":1,"fee":0,"cash_value":-1,"cash_ccy":"GBP","notes":"s5","created_at":"2026-12-22T12:00:00.000Z","source_key":"zz:s5:m1"}]'::jsonb,
     '[]'::jsonb, null, '00000000-0000-0000-0000-0000000a5101')) = 1);
select pg_temp.must('manual run: committed, no ledger record',
  (select status = 'committed' and (reconciliation is null or not (reconciliation ? 'ledger')) from public.import_runs where id = '00000000-0000-0000-0000-0000000a5101'));
select pg_temp.must('a call without any run (CSV path) still works',
  (select count(*) from public.ingest_commit('00000000-0000-0000-0000-0000000a5001',
     '[{"portfolio_id":"00000000-0000-0000-0000-0000000a50a3","asset_id":"00000000-0000-0000-0000-0000000a50f1","type":"BUY","date":"2026-03-02","quantity":1,"price":1,"fee":0,"created_at":"2026-12-22T12:00:00.000Z"}]'::jsonb)) = 1);

select pg_temp.new_run('00000000-0000-0000-0000-0000000a5102', 'automated');
select pg_temp.must_fail('an automated run without a guard is refused',
  pg_temp.commit_sql('00000000-0000-0000-0000-0000000a5102', 'zz:s5:a0', null), '42501', 'requires the automation guard');
select pg_temp.must_fail('a guard without a run is refused',
  format($q$select count(*) from public.ingest_commit('00000000-0000-0000-0000-0000000a5001', '[]'::jsonb, '[]'::jsonb, null, null, null, %L::jsonb)$q$,
    jsonb_build_object('decision_head', null, 'ledger_fingerprint', pg_temp.fp())::text), '22023');
select pg_temp.must_fail('a guard without decision_head is refused',
  format($q$select count(*) from public.ingest_commit('00000000-0000-0000-0000-0000000a5001', '[]'::jsonb, '[]'::jsonb, null, '00000000-0000-0000-0000-0000000a5102', null, %L::jsonb)$q$,
    jsonb_build_object('ledger_fingerprint', pg_temp.fp())::text), '22023');
select pg_temp.must_fail('a guard with a malformed fingerprint is refused',
  pg_temp.commit_sql('00000000-0000-0000-0000-0000000a5102', 'zz:s5:a0', pg_temp.guard(null, 'abc')), '22023');
select pg_temp.must('the refused calls left the run started and wrote nothing',
  (select status = 'started' from public.import_runs where id = '00000000-0000-0000-0000-0000000a5102')
  and not exists (select 1 from public.transactions where source_key = 'zz:s5:a0'));

-- ---------------------------------------------------------------- ingest_commit: the guard
select pg_temp.must_fail('stale fingerprint: refused ledger_changed',
  pg_temp.commit_sql('00000000-0000-0000-0000-0000000a5102', 'zz:s5:a1', pg_temp.guard(null, repeat('0', 64))), 'HH409', 'ledger_changed');
select pg_temp.must_fail('a decision head that does not exist: refused automation_state_changed',
  pg_temp.commit_sql('00000000-0000-0000-0000-0000000a5102', 'zz:s5:a1', pg_temp.guard('00000000-0000-0000-0000-0000000a5999', pg_temp.fp())), 'HH409', 'automation_state_changed');
select pg_temp.must('nothing was written by the refusals; run still started',
  (select status = 'started' from public.import_runs where id = '00000000-0000-0000-0000-0000000a5102')
  and not exists (select 1 from public.transactions where source_key = 'zz:s5:a1'));

insert into fps values ('before a1', pg_temp.fp());
select pg_temp.must('automated run with the right guard commits',
  (select count(*) from public.ingest_commit('00000000-0000-0000-0000-0000000a5001',
     '[{"portfolio_id":"00000000-0000-0000-0000-0000000a50a1","asset_id":"00000000-0000-0000-0000-0000000a50f1","type":"BUY","date":"2026-03-02","quantity":1,"price":1,"fee":0,"cash_value":-1,"cash_ccy":"GBP","notes":"s5","created_at":"2026-12-22T12:00:00.000Z","source_key":"zz:s5:a1"}]'::jsonb,
     '[]'::jsonb, null, '00000000-0000-0000-0000-0000000a5102', null,
     jsonb_build_object('decision_head', null, 'ledger_fingerprint', pg_temp.fp()))) = 1);
select pg_temp.must('ledger.before = the checked fingerprint; ledger.after = the data as committed',
  (select r.status = 'committed'
      and r.reconciliation->'ledger'->>'before' = (select sha from fps where step = 'before a1')
      and r.reconciliation->'ledger'->>'after' = pg_temp.fp()
      and r.reconciliation->'ledger'->>'after' <> r.reconciliation->'ledger'->>'before'
      and (r.reconciliation->'ledger'->>'version')::int = 1
     from public.import_runs r where r.id = '00000000-0000-0000-0000-0000000a5102'));

-- nothing_new with the guard: before = after
select pg_temp.new_run('00000000-0000-0000-0000-0000000a5103', 'automated');
select pg_temp.must('automated nothing-new run commits with the guard',
  (select count(*) from public.ingest_commit('00000000-0000-0000-0000-0000000a5001', '[]'::jsonb, '[]'::jsonb, null,
     '00000000-0000-0000-0000-0000000a5103', null, jsonb_build_object('decision_head', null, 'ledger_fingerprint', pg_temp.fp()))) = 0);
select pg_temp.must('nothing_new: ledger.before = ledger.after = current',
  (select r.status = 'nothing_new' and r.reconciliation->'ledger'->>'before' = pg_temp.fp() and r.reconciliation->'ledger'->>'after' = pg_temp.fp()
     from public.import_runs r where r.id = '00000000-0000-0000-0000-0000000a5103'));

-- Pause: refused while paused, whatever head the caller names.
insert into public.automation_decisions (id, user_id, broker, kind, actor, follows, reason_code)
  values ('00000000-0000-0000-0000-0000000a5201', '00000000-0000-0000-0000-0000000a5001', 'IBKR', 'pause', 'job', null, 'reconciliation_mismatch');
select pg_temp.new_run('00000000-0000-0000-0000-0000000a5104', 'automated');
select pg_temp.must_fail('paused: refused automation_paused (caller names no head)',
  pg_temp.commit_sql('00000000-0000-0000-0000-0000000a5104', 'zz:s5:a4', pg_temp.guard(null, pg_temp.fp())), 'HH409', 'automation_paused');
select pg_temp.must_fail('paused: refused automation_paused (caller names the pause itself)',
  pg_temp.commit_sql('00000000-0000-0000-0000-0000000a5104', 'zz:s5:a4', pg_temp.guard('00000000-0000-0000-0000-0000000a5201', pg_temp.fp())), 'HH409', 'automation_paused');
-- Another broker's pause does not block IBKR.
insert into public.automation_decisions (id, user_id, broker, kind, actor, follows, reason_code, note, details)
  values ('00000000-0000-0000-0000-0000000a5202', '00000000-0000-0000-0000-0000000a5001', 'IBKR', 'resume', 'owner', '00000000-0000-0000-0000-0000000a5201', 'checked', 'ok', '{}');
insert into public.automation_decisions (user_id, broker, kind, actor, follows, reason_code)
  values ('00000000-0000-0000-0000-0000000a5001', 'T212', 'pause', 'job', null, 'reconciliation_mismatch');
select pg_temp.must_fail('resumed, but the caller checked before the resume: automation_state_changed',
  pg_temp.commit_sql('00000000-0000-0000-0000-0000000a5104', 'zz:s5:a4', pg_temp.guard(null, pg_temp.fp())), 'HH409', 'automation_state_changed');
select pg_temp.must_fail('resumed, caller names the old pause: automation_state_changed',
  pg_temp.commit_sql('00000000-0000-0000-0000-0000000a5104', 'zz:s5:a4', pg_temp.guard('00000000-0000-0000-0000-0000000a5201', pg_temp.fp())), 'HH409', 'automation_state_changed');
select pg_temp.must('resumed, caller names the resume; a T212 pause does not block IBKR: commits',
  (select count(*) from public.ingest_commit('00000000-0000-0000-0000-0000000a5001',
     '[{"portfolio_id":"00000000-0000-0000-0000-0000000a50a1","asset_id":"00000000-0000-0000-0000-0000000a50f1","type":"BUY","date":"2026-03-02","quantity":1,"price":1,"fee":0,"cash_value":-1,"cash_ccy":"GBP","notes":"s5","created_at":"2026-12-22T12:00:00.000Z","source_key":"zz:s5:a4"}]'::jsonb,
     '[]'::jsonb, null, '00000000-0000-0000-0000-0000000a5104', null,
     jsonb_build_object('decision_head', '00000000-0000-0000-0000-0000000a5202', 'ledger_fingerprint', pg_temp.fp()))) = 1);
-- A held-run resolution is not part of the pause chain and does not change the head.
select pg_temp.new_run('00000000-0000-0000-0000-0000000a5105', 'automated');
insert into public.import_runs (id, user_id, broker, origin, portfolio_ids, status, error_code)
  values ('00000000-0000-0000-0000-0000000a5106', '00000000-0000-0000-0000-0000000a5001', 'IBKR', 'manual', '{00000000-0000-0000-0000-0000000a50a3}', 'held', 'readback_mismatch');
select public.resolve_held_run('00000000-0000-0000-0000-0000000a5001', '00000000-0000-0000-0000-0000000a5106', 'checked', '{}');
select pg_temp.must('a held-run resolution does not count as a pause/resume head',
  (select count(*) from public.ingest_commit('00000000-0000-0000-0000-0000000a5001', '[]'::jsonb, '[]'::jsonb, null,
     '00000000-0000-0000-0000-0000000a5105', null, jsonb_build_object('decision_head', '00000000-0000-0000-0000-0000000a5202', 'ledger_fingerprint', pg_temp.fp()))) = 0);

-- Data changed after the check: every kind of change is refused.
create or replace function pg_temp.refused_after(p_name text, p_change text, p_run uuid) returns void language plpgsql as $$
declare v_fp text := pg_temp.fp(); v_n bigint := (select count(*) from public.transactions);
begin
  execute p_change;
  perform pg_temp.must_fail('ledger_changed after ' || p_name,
    pg_temp.commit_sql(p_run, 'zz:s5:x', pg_temp.guard('00000000-0000-0000-0000-0000000a5202', v_fp)), 'HH409', 'ledger_changed');
end $$;
select pg_temp.new_run('00000000-0000-0000-0000-0000000a5107', 'automated');
savepoint s; select pg_temp.refused_after('an edit (notes only)', $q$update public.transactions set notes = 'x' where id = '00000000-0000-0000-0000-0000000a50c2'$q$, '00000000-0000-0000-0000-0000000a5107'); rollback to s;
savepoint s; select pg_temp.refused_after('a delete', $q$delete from public.transactions where id = '00000000-0000-0000-0000-0000000a50c2'$q$, '00000000-0000-0000-0000-0000000a5107'); rollback to s;
savepoint s; select pg_temp.refused_after('a manual insert', $q$insert into public.transactions (portfolio_id, asset_id, type, date, quantity, price, fee) values ('00000000-0000-0000-0000-0000000a50a2','00000000-0000-0000-0000-0000000a50f1','DIV','2026-03-05',0,0,0)$q$, '00000000-0000-0000-0000-0000000a5107'); rollback to s;
savepoint s; select pg_temp.refused_after('a new transfer', $q$insert into public.transfers (status, out_transaction_id, asset_id, quantity, native_cost, native_ccy) values ('external_out','00000000-0000-0000-0000-0000000a50c1','00000000-0000-0000-0000-0000000a50f1',4,4,'GBP')$q$, '00000000-0000-0000-0000-0000000a5107'); rollback to s;
savepoint s; select pg_temp.refused_after('a new alias', $q$insert into public.asset_aliases (alias, asset_id) values ('ZZS5ALIAS2','00000000-0000-0000-0000-0000000a50f1')$q$, '00000000-0000-0000-0000-0000000a5107'); rollback to s;
savepoint s; select pg_temp.refused_after('a price multiplier change', $q$update public.assets set price_multiplier = 0.01 where id = '00000000-0000-0000-0000-0000000a50f1'$q$, '00000000-0000-0000-0000-0000000a5107'); rollback to s;
select pg_temp.must('run still started after all refusals',
  (select status = 'started' from public.import_runs where id = '00000000-0000-0000-0000-0000000a5107'));

rollback;
\echo AUTOMATION COMMIT GUARD DB CHECKS PASSED
