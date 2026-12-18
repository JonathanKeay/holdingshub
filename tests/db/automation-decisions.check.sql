-- Database checks for broker ingestion step 4, Step 4
-- (supabase/migrations/20261221090000_automation_decisions.sql).
--
-- LOCAL DEV DATABASE ONLY. Never run against PROD. Everything runs inside one
-- transaction that ALWAYS rolls back: throwaway auth users, a portfolio, runs
-- and decisions are created and discarded. No existing row is read or changed.
--
-- Run:
--   docker exec -i supabase_db_holdingshub psql -U postgres -v ON_ERROR_STOP=1 \
--     < tests/db/automation-decisions.check.sql
-- Prints "AUTOMATION DECISIONS DB CHECKS PASSED"; any failed check raises an error.

begin;

insert into auth.users (id, aud, role, email) values
  ('00000000-0000-0000-0000-0000000a4001', 'authenticated', 'authenticated', 's4-check-owner-a@example.invalid'),
  ('00000000-0000-0000-0000-0000000a4002', 'authenticated', 'authenticated', 's4-check-owner-b@example.invalid');
insert into public.portfolios (id, name, base_currency, user_id) values
  ('00000000-0000-0000-0000-0000000a40a1', 'ZZ S4 CHECK A', 'GBP', '00000000-0000-0000-0000-0000000a4001');
insert into public.import_runs (id, user_id, broker, origin, portfolio_ids, status, error_code, error_message) values
  ('00000000-0000-0000-0000-0000000a4101', '00000000-0000-0000-0000-0000000a4001', 'IBKR', 'manual', '{00000000-0000-0000-0000-0000000a40a1}', 'held', 'readback_mismatch', 'synthetic'),
  ('00000000-0000-0000-0000-0000000a4102', '00000000-0000-0000-0000-0000000a4001', 'IBKR', 'manual', '{00000000-0000-0000-0000-0000000a40a1}', 'failed', 'stale_plan', 'synthetic'),
  ('00000000-0000-0000-0000-0000000a4103', '00000000-0000-0000-0000-0000000a4001', 'ETORO', 'manual', '{00000000-0000-0000-0000-0000000a40a1}', 'held', 'Weird-Code!', 'synthetic');

create temp table expect_fail (name text primary key, sql text);
create or replace function pg_temp.must_fail(p_name text, p_sql text, p_errcode text default null) returns void language plpgsql as $$
begin
  begin
    execute p_sql;
  exception when others then
    if p_errcode is not null and sqlstate <> p_errcode then
      raise exception 'CHECK FAILED (%): failed with % (%), expected %', p_name, sqlstate, sqlerrm, p_errcode;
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

-- ---------------------------------------------------------------- access
select pg_temp.must('no anon or authenticated privilege', not exists (
  select 1 from information_schema.role_table_grants where table_name = 'automation_decisions' and grantee in ('anon', 'authenticated', 'PUBLIC')));
select pg_temp.must('service_role: select and insert only', (
  select array_agg(privilege_type::text order by privilege_type::text) from information_schema.role_table_grants
  where table_name = 'automation_decisions' and grantee = 'service_role') = array['INSERT', 'SELECT']);
select pg_temp.must('row level security on', (select relrowsecurity from pg_class where oid = 'public.automation_decisions'::regclass));
select pg_temp.must('resolve_held_run: service role only', has_function_privilege('service_role', 'public.resolve_held_run(uuid,uuid,text,jsonb)', 'execute')
  and not has_function_privilege('authenticated', 'public.resolve_held_run(uuid,uuid,text,jsonb)', 'execute')
  and not has_function_privilege('anon', 'public.resolve_held_run(uuid,uuid,text,jsonb)', 'execute'));

set local role authenticated;
select pg_temp.must_fail('authenticated cannot read decisions', 'select * from public.automation_decisions', '42501');
select pg_temp.must_fail('authenticated cannot call resolve_held_run',
  $q$select public.resolve_held_run('00000000-0000-0000-0000-0000000a4001', '00000000-0000-0000-0000-0000000a4101', 'x', '{}')$q$, '42501');
reset role;

-- ---------------------------------------------------------------- the pause chain (as the service role)
set local role service_role;
select pg_temp.must_fail('first decision must be a pause',
  $q$insert into public.automation_decisions (user_id, broker, kind, actor, reason_code, note) values ('00000000-0000-0000-0000-0000000a4001', 'IBKR', 'resume', 'owner', 'manual', 'n')$q$, '23514');
insert into public.automation_decisions (id, user_id, broker, kind, actor, reason_code, details) values
  ('00000000-0000-0000-0000-0000000a4201', '00000000-0000-0000-0000-0000000a4001', 'IBKR', 'pause', 'job', 'new_reconciling_item', '{"attemptId":"a1"}');
select pg_temp.must_fail('a second first link is refused',
  $q$insert into public.automation_decisions (user_id, broker, kind, actor, reason_code) values ('00000000-0000-0000-0000-0000000a4001', 'IBKR', 'pause', 'owner', 'manual')$q$, '23505');
select pg_temp.must_fail('pause cannot follow a pause',
  $q$insert into public.automation_decisions (user_id, broker, kind, actor, follows, reason_code) values ('00000000-0000-0000-0000-0000000a4001', 'IBKR', 'pause', 'owner', '00000000-0000-0000-0000-0000000a4201', 'manual')$q$, '23514');
select pg_temp.must_fail('resume by the job is refused',
  $q$insert into public.automation_decisions (user_id, broker, kind, actor, follows, reason_code, note) values ('00000000-0000-0000-0000-0000000a4001', 'IBKR', 'resume', 'job', '00000000-0000-0000-0000-0000000a4201', 'checked', 'n')$q$, '23514');
select pg_temp.must_fail('resume without a note is refused',
  $q$insert into public.automation_decisions (user_id, broker, kind, actor, follows, reason_code) values ('00000000-0000-0000-0000-0000000a4001', 'IBKR', 'resume', 'owner', '00000000-0000-0000-0000-0000000a4201', 'checked')$q$, '23514');
select pg_temp.must_fail('blank note is refused',
  $q$insert into public.automation_decisions (user_id, broker, kind, actor, follows, reason_code, note) values ('00000000-0000-0000-0000-0000000a4001', 'IBKR', 'resume', 'owner', '00000000-0000-0000-0000-0000000a4201', 'checked', '   ')$q$, '23514');
select pg_temp.must_fail('another owner cannot follow this chain',
  $q$insert into public.automation_decisions (user_id, broker, kind, actor, follows, reason_code, note) values ('00000000-0000-0000-0000-0000000a4002', 'IBKR', 'resume', 'owner', '00000000-0000-0000-0000-0000000a4201', 'checked', 'n')$q$, '23514');
select pg_temp.must_fail('another broker cannot follow this chain',
  $q$insert into public.automation_decisions (user_id, broker, kind, actor, follows, reason_code, note) values ('00000000-0000-0000-0000-0000000a4001', 'T212', 'resume', 'owner', '00000000-0000-0000-0000-0000000a4201', 'checked', 'n')$q$, '23514');
select pg_temp.must_fail('invalid reason code is refused',
  $q$insert into public.automation_decisions (user_id, broker, kind, actor, reason_code) values ('00000000-0000-0000-0000-0000000a4002', 'IBKR', 'pause', 'owner', 'Bad Code')$q$, '23514');
select pg_temp.must_fail('details must be an object',
  $q$insert into public.automation_decisions (user_id, broker, kind, actor, reason_code, details) values ('00000000-0000-0000-0000-0000000a4002', 'IBKR', 'pause', 'owner', 'manual', '[]')$q$, '23514');

-- Resume with approved items (one row: atomic).
insert into public.automation_decisions (id, user_id, broker, kind, actor, follows, reason_code, note, details) values
  ('00000000-0000-0000-0000-0000000a4202', '00000000-0000-0000-0000-0000000a4001', 'IBKR', 'resume', 'owner', '00000000-0000-0000-0000-0000000a4201',
   'approved_items', 'approved the ADR fee', '{"approvedItems":[{"kind":"late_fx_posting","amount":"0.001"}]}');
-- The race: a job pause and a second resume both following the same decision; only one may succeed.
insert into public.automation_decisions (id, user_id, broker, kind, actor, follows, reason_code) values
  ('00000000-0000-0000-0000-0000000a4203', '00000000-0000-0000-0000-0000000a4001', 'IBKR', 'pause', 'job', '00000000-0000-0000-0000-0000000a4202', 'reconciliation_mismatch');
select pg_temp.must_fail('two successors of one decision are refused (race)',
  $q$insert into public.automation_decisions (user_id, broker, kind, actor, follows, reason_code) values ('00000000-0000-0000-0000-0000000a4001', 'IBKR', 'pause', 'owner', '00000000-0000-0000-0000-0000000a4202', 'manual')$q$, '23505');
select pg_temp.must_fail('a stale resume (of an older pause) is refused',
  $q$insert into public.automation_decisions (user_id, broker, kind, actor, follows, reason_code, note) values ('00000000-0000-0000-0000-0000000a4001', 'IBKR', 'resume', 'owner', '00000000-0000-0000-0000-0000000a4201', 'checked', 'n')$q$, '23505');
insert into public.automation_decisions (user_id, broker, kind, actor, reason_code) values ('00000000-0000-0000-0000-0000000a4002', 'IBKR', 'pause', 'owner', 'manual');
select pg_temp.must('another owner has an independent chain', (
  select count(*) = 1 from public.automation_decisions where user_id = '00000000-0000-0000-0000-0000000a4002'));

-- ---------------------------------------------------------------- add-only
select pg_temp.must_fail('the service role cannot update', $q$update public.automation_decisions set note = 'x'$q$, '42501');
select pg_temp.must_fail('the service role cannot delete', $q$delete from public.automation_decisions$q$, '42501');
select pg_temp.must_fail('the service role cannot truncate', $q$truncate public.automation_decisions$q$, '42501');
reset role;
select pg_temp.must_fail('even the table owner cannot update (trigger)', $q$update public.automation_decisions set note = 'x' where id = '00000000-0000-0000-0000-0000000a4201'$q$, '42501');
select pg_temp.must_fail('even the table owner cannot delete (trigger)', $q$delete from public.automation_decisions where id = '00000000-0000-0000-0000-0000000a4201'$q$, '42501');
select pg_temp.must_fail('even the table owner cannot truncate (trigger)', $q$truncate public.automation_decisions$q$, '42501');

-- ---------------------------------------------------------------- held-run resolution
set local role service_role;
select pg_temp.must_fail('resolution needs a note',
  $q$select public.resolve_held_run('00000000-0000-0000-0000-0000000a4001', '00000000-0000-0000-0000-0000000a4101', '  ', '{}')$q$, '23514');
select pg_temp.must_fail('another owner cannot resolve the run',
  $q$select public.resolve_held_run('00000000-0000-0000-0000-0000000a4002', '00000000-0000-0000-0000-0000000a4101', 'checked', '{}')$q$, 'P0002');
select pg_temp.must_fail('a run that is not held cannot be resolved',
  $q$select public.resolve_held_run('00000000-0000-0000-0000-0000000a4001', '00000000-0000-0000-0000-0000000a4102', 'checked', '{}')$q$, '23514');
select pg_temp.must('the owner resolves a held run', (
  select public.resolve_held_run('00000000-0000-0000-0000-0000000a4001', '00000000-0000-0000-0000-0000000a4101', '  verified: read-back passes  ', '{"verification":{"readback":"ok"}}') is not null));
select pg_temp.must('the run is resolved with time and trimmed note', (
  select status = 'resolved' and resolved_at is not null and resolution_note = 'verified: read-back passes'
  from public.import_runs where id = '00000000-0000-0000-0000-0000000a4101'));
select pg_temp.must('the decision records the run, reason and details', (
  select count(*) = 1 from public.automation_decisions where run_id = '00000000-0000-0000-0000-0000000a4101'
    and kind = 'resolve_held_run' and actor = 'owner' and reason_code = 'readback_mismatch' and details->'verification'->>'readback' = 'ok'));
select pg_temp.must_fail('a resolved run cannot be resolved again',
  $q$select public.resolve_held_run('00000000-0000-0000-0000-0000000a4001', '00000000-0000-0000-0000-0000000a4101', 'again', '{}')$q$, '23514');
select public.resolve_held_run('00000000-0000-0000-0000-0000000a4001', '00000000-0000-0000-0000-0000000a4103', 'checked', '{}');
select pg_temp.must('an odd error code is recorded as "held" (any broker)', (
  select reason_code = 'held' and broker = 'ETORO' from public.automation_decisions where run_id = '00000000-0000-0000-0000-0000000a4103'));
select pg_temp.must_fail('a resolution outside the function cannot omit its run',
  $q$insert into public.automation_decisions (user_id, broker, kind, actor, reason_code, note) values ('00000000-0000-0000-0000-0000000a4001', 'IBKR', 'resolve_held_run', 'owner', 'x', 'n')$q$, '23514');
reset role;

-- ---------------------------------------------------------------- run constraints
select pg_temp.must_fail('resolved needs resolved_at and a note',
  $q$update public.import_runs set status = 'resolved' where id = '00000000-0000-0000-0000-0000000a4102'$q$, '23514');
select pg_temp.must_fail('resolved_at only with status resolved',
  $q$update public.import_runs set resolved_at = now(), resolution_note = 'x' where id = '00000000-0000-0000-0000-0000000a4102'$q$, '23514');
select pg_temp.must_fail('unknown statuses are still refused',
  $q$update public.import_runs set status = 'released' where id = '00000000-0000-0000-0000-0000000a4102'$q$, '23514');

do $$ begin raise notice 'AUTOMATION DECISIONS DB CHECKS PASSED'; end $$;
rollback;
