-- Broker ingestion Phase 1, batch 2 (docs/BROKER-INGESTION-DESIGN.md §6, §10).
--
-- Adds only what the agreed design needs before any broker adapter exists:
--   1. transactions.source_key (+ unique per portfolio, write-once)
--   2. portfolios.broker_account_ref, portfolios.ingest_baseline
--   3. import_runs, import_acknowledgements (service-role only)
--   4. a per-owner insert lock on transactions (all writers)
--   5. ingest_commit(): the single atomic, ownership-checked commit
-- Changes no existing column, row, policy or calculation. Every existing
-- row keeps source_key = NULL; the accounting engine never reads it.
-- No explicit begin/commit: like every other migration here, the Supabase CLI
-- applies the whole file in one transaction (all or nothing).

-- ---------------------------------------------------------------- 1. source_key
alter table public.transactions
  add column source_key text,
  add constraint transactions_source_key_not_blank
    check (source_key is null or length(btrim(source_key)) > 0);

-- One broker transaction can exist only once per portfolio. Rows without a
-- key (all existing rows, CSV imports, manual entries) are unaffected.
create unique index transactions_portfolio_source_key_key
  on public.transactions (portfolio_id, source_key)
  where source_key is not null;

-- Write-once: a key may be set on a row that has none (adoption) but never
-- changed or removed afterwards, by anyone. Deleting a row is unaffected.
create function public.transactions_source_key_write_once()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if old.source_key is not null and new.source_key is distinct from old.source_key then
    raise exception 'transactions.source_key is write-once (transaction %)', old.id
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

create trigger transactions_source_key_write_once
  before update of source_key on public.transactions
  for each row execute function public.transactions_source_key_write_once();

-- ---------------------------------------------------------------- 2. portfolio identity + baseline
alter table public.portfolios
  add column broker_account_ref text,
  add column ingest_baseline date,
  add constraint portfolios_broker_account_ref_format
    check (broker_account_ref is null or broker_account_ref ~ '^(IBKR|T212|ETORO):\S.*$');

-- One broker account maps to at most one of a user's portfolios.
create unique index portfolios_user_broker_account_ref_key
  on public.portfolios (user_id, broker_account_ref)
  where broker_account_ref is not null;

-- ---------------------------------------------------------------- 3. run records + acknowledgements
create table public.import_runs (
  id                       uuid primary key default gen_random_uuid(),
  user_id                  uuid not null references auth.users(id),
  broker                   text not null check (broker in ('IBKR', 'T212', 'ETORO')),
  origin                   text not null check (origin in ('manual', 'automated')),
  portfolio_ids            uuid[] not null default '{}',
  status                   text not null default 'started'
                             check (status in ('started', 'held', 'failed', 'committed',
                                               'transfers_pending', 'complete', 'nothing_new')),
  report_path              text,
  report_sha256            text check (report_sha256 is null or report_sha256 ~ '^[0-9a-f]{64}$'),
  report_filename          text,
  coverage_from            date,
  coverage_to              date,
  complete_through         date,
  coverage_source          text check (coverage_source is null or coverage_source in
                             ('broker_request', 'report_metadata', 'file_name', 'user_stated')),
  plan_fingerprint         text,
  counts                   jsonb not null default '{}'::jsonb,
  reconciliation           jsonb,
  transfer_transaction_ids uuid[] not null default '{}',
  error_code               text,
  error_message            text,
  created_at               timestamptz not null default now(),
  finished_at              timestamptz,
  constraint import_runs_coverage_order check (coverage_from is null or coverage_to is null or coverage_from <= coverage_to)
);
create index import_runs_user_created_idx on public.import_runs (user_id, created_at desc);

create table public.import_acknowledgements (
  id              uuid primary key default gen_random_uuid(),
  portfolio_id    uuid not null references public.portfolios(id) on delete cascade,
  source_key      text not null check (length(btrim(source_key)) > 0),
  note            text not null check (length(btrim(note)) > 0),
  acknowledged_at timestamptz not null default now(),
  constraint import_acknowledgements_portfolio_key unique (portfolio_id, source_key)
);

-- Server-side (service role) only: no browser access at all. RLS on with no
-- policies is defence in depth on top of the revoke.
revoke all on public.import_runs, public.import_acknowledgements from public, anon, authenticated;
alter table public.import_runs enable row level security;
alter table public.import_acknowledgements enable row level security;

-- ---------------------------------------------------------------- 4. per-owner insert lock (all writers)
-- Every insert into transactions (CSV import, native commit, manual Add form,
-- cash tool, direct SQL) takes a transaction-scoped lock on the OWNER of the
-- portfolio it writes to, held until that write commits. Two writers for the
-- same owner therefore never interleave; different owners never wait for
-- each other. Because every application write touches one owner only, a
-- write holds at most one such lock, so these locks cannot deadlock.
-- ingest_commit() takes the same lock up front; re-taking it is a no-op.
--
-- Runs with the writer's own rights (no privilege elevation). A signed-in
-- user can only see their own portfolios; if the owner is not visible the
-- insert is not one RLS will allow, so no lock is needed and RLS (checked
-- after this trigger) refuses it as today.
create function public.transactions_owner_insert_lock()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_owner uuid;
begin
  select p.user_id into v_owner from public.portfolios p where p.id = new.portfolio_id;
  if v_owner is not null then
    perform pg_advisory_xact_lock(hashtextextended('holdingshub.owner.' || v_owner::text, 0));
  end if;
  return new;
end;
$$;

create trigger transactions_owner_insert_lock
  before insert on public.transactions
  for each row execute function public.transactions_owner_insert_lock();

-- ---------------------------------------------------------------- 5. ingest_commit
-- One atomic commit for an import. Called only by server code with the
-- service-role key, passing the AUTHENTICATED user's id (exactly as the
-- import route scopes portfolio matching today).
--
-- p_rows        jsonb array of transaction rows exactly as the existing
--               TypeScript row builder produces them (+ optional source_key).
-- p_adoptions   jsonb array of { transaction_id, source_key, expected: {
--               portfolio_id, asset_id, type, date, quantity, price, fee,
--               cash_value } } — key written onto an existing unkeyed row.
-- p_expected_identical  jsonb array, one integer per p_rows element: how many
--               identical existing rows the caller saw (and, for CSV, the user
--               acknowledged) at preview. Re-counted under the lock; any
--               difference aborts with 'stale_plan' (nothing written).
-- p_run_id      optional import_runs id, set to 'committed' (or 'nothing_new')
--               in the same transaction.
--
-- Raises (whole call rolled back, nothing written) on: missing created_at,
-- foreign portfolio, stale adoption target, existing key, changed duplicate picture.
-- Returns the inserted rows' id, portfolio_id, asset_id, type, quantity,
-- date, notes — the same columns the route reads back for transfers today.
create function public.ingest_commit(
  p_user_id uuid,
  p_rows jsonb,
  p_adoptions jsonb default '[]'::jsonb,
  p_expected_identical jsonb default null,
  p_run_id uuid default null
)
returns table (id uuid, portfolio_id uuid, asset_id uuid, type text, quantity numeric, date timestamptz, notes text)
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
#variable_conflict use_column
declare
  v_portfolios uuid[];
  v_foreign int;
  v_bad int;
  v_inserted int;
begin
  if p_user_id is null then
    raise exception 'ingest_commit: user id is required' using errcode = 'invalid_parameter_value';
  end if;
  if p_rows is null or jsonb_typeof(p_rows) <> 'array'
     or jsonb_typeof(coalesce(p_adoptions, '[]'::jsonb)) <> 'array' then
    raise exception 'ingest_commit: rows and adoptions must be JSON arrays' using errcode = 'invalid_parameter_value';
  end if;

  -- Replay order depends on created_at (§7), so every row must carry the
  -- value the row builder chose; never fall back to a default.
  select count(*) into v_bad from jsonb_array_elements(p_rows) r
   where jsonb_typeof(r->'created_at') is distinct from 'string';
  if v_bad > 0 then
    raise exception 'ingest_commit: every row needs created_at (% row(s) without it)', v_bad
      using errcode = 'invalid_parameter_value';
  end if;

  -- Every portfolio touched, from rows and from adoption targets.
  select coalesce(array_agg(distinct x.pid order by x.pid), '{}') into v_portfolios from (
    select (r->>'portfolio_id')::uuid as pid from jsonb_array_elements(p_rows) r
    union
    select t.portfolio_id from jsonb_array_elements(coalesce(p_adoptions, '[]'::jsonb)) a
      join public.transactions t on t.id = (a->>'transaction_id')::uuid
  ) x;

  -- Ownership: every one must belong to this user. Same rule the route applies.
  select count(*) into v_foreign
    from unnest(v_portfolios) pid
   where not exists (select 1 from public.portfolios p where p.id = pid and p.user_id = p_user_id);
  if v_foreign > 0 then
    raise exception 'ingest_commit: % portfolio(s) do not belong to this user', v_foreign
      using errcode = 'insufficient_privilege';
  end if;

  -- The owner lock: no other insert for this owner can interleave.
  perform pg_advisory_xact_lock(hashtextextended('holdingshub.owner.' || p_user_id::text, 0));

  -- Adoption targets are row-locked, then must still be unkeyed and
  -- unchanged (an edit or delete in progress is waited for, then seen).
  perform 1 from public.transactions t
   where t.id in (select (a->>'transaction_id')::uuid
                    from jsonb_array_elements(coalesce(p_adoptions, '[]'::jsonb)) a)
   order by t.id
     for update;
  select count(*) into v_bad
    from jsonb_array_elements(coalesce(p_adoptions, '[]'::jsonb)) a
    left join public.transactions t on t.id = (a->>'transaction_id')::uuid
   where t.id is null
      or t.source_key is not null
      or t.portfolio_id is distinct from (a->'expected'->>'portfolio_id')::uuid
      or t.asset_id     is distinct from (a->'expected'->>'asset_id')::uuid
      or t.type         is distinct from (a->'expected'->>'type')
      or t.date         is distinct from (a->'expected'->>'date')::timestamptz
      or t.quantity     is distinct from (a->'expected'->>'quantity')::numeric
      or t.price        is distinct from (a->'expected'->>'price')::numeric
      or t.fee          is distinct from (a->'expected'->>'fee')::numeric
      or t.cash_value   is distinct from (a->'expected'->>'cash_value')::numeric;
  if v_bad > 0 then
    raise exception 'ingest_commit: stale_plan (% adoption target(s) changed since preview)', v_bad
      using errcode = 'serialization_failure';
  end if;

  -- No new key may already exist (the unique index is the final backstop).
  select count(*) into v_bad
    from jsonb_array_elements(p_rows) r
    join public.transactions t
      on t.portfolio_id = (r->>'portfolio_id')::uuid and t.source_key = r->>'source_key'
   where r ? 'source_key' and r->>'source_key' is not null;
  if v_bad > 0 then
    raise exception 'ingest_commit: stale_plan (% key(s) already imported)', v_bad
      using errcode = 'serialization_failure';
  end if;

  -- The duplicate picture must be what the caller saw at preview.
  if p_expected_identical is not null then
    select count(*) into v_bad
      from jsonb_array_elements(p_rows) with ordinality r(j, n)
     where (select count(*) from public.transactions t
             where t.portfolio_id = (r.j->>'portfolio_id')::uuid
               and t.asset_id     is not distinct from (r.j->>'asset_id')::uuid
               and t.type         = r.j->>'type'
               and t.date         = (r.j->>'date')::timestamptz
               and t.quantity     is not distinct from (r.j->>'quantity')::numeric
               and t.price        is not distinct from (r.j->>'price')::numeric
               and t.fee          is not distinct from (r.j->>'fee')::numeric
               and t.cash_value   is not distinct from (r.j->>'cash_value')::numeric)
           <> coalesce((p_expected_identical->>(r.n::int - 1))::int, -1);
    if v_bad > 0 then
      raise exception 'ingest_commit: stale_plan (duplicate check changed for % row(s))', v_bad
        using errcode = 'serialization_failure';
    end if;
  end if;

  update public.transactions t
     set source_key = a->>'source_key'
    from jsonb_array_elements(coalesce(p_adoptions, '[]'::jsonb)) a
   where t.id = (a->>'transaction_id')::uuid
     and t.source_key is null;

  return query
  insert into public.transactions as t
    (portfolio_id, asset_id, type, date, created_at, quantity, price, fee,
     cash_value, cash_ccy, settle_value, settle_ccy, cash_fx_to_portfolio,
     notes, split_factor, source_key)
  select (e.j->>'portfolio_id')::uuid, (e.j->>'asset_id')::uuid, e.j->>'type',
         (e.j->>'date')::timestamptz, (e.j->>'created_at')::timestamptz,
         (e.j->>'quantity')::numeric, (e.j->>'price')::numeric, (e.j->>'fee')::numeric,
         (e.j->>'cash_value')::numeric, e.j->>'cash_ccy',
         (e.j->>'settle_value')::numeric, e.j->>'settle_ccy',
         (e.j->>'cash_fx_to_portfolio')::numeric, e.j->>'notes',
         (e.j->>'split_factor')::numeric, e.j->>'source_key'
    from jsonb_array_elements(p_rows) with ordinality as e(j, n)
   order by e.n
  returning t.id, t.portfolio_id, t.asset_id, t.type, t.quantity, t.date, t.notes;

  get diagnostics v_inserted = row_count;

  if p_run_id is not null then
    update public.import_runs ir
       set status = case when v_inserted = 0 and jsonb_array_length(coalesce(p_adoptions, '[]'::jsonb)) = 0
                         then 'nothing_new' else 'committed' end,
           counts = ir.counts || jsonb_build_object('inserted', v_inserted,
                                                    'adopted', jsonb_array_length(coalesce(p_adoptions, '[]'::jsonb)))
     where ir.id = p_run_id and ir.user_id = p_user_id and ir.status = 'started';
    if not found then
      raise exception 'ingest_commit: run % is not an open run of this user', p_run_id
        using errcode = 'insufficient_privilege';
    end if;
  end if;
end;
$$;

revoke execute on function public.ingest_commit(uuid, jsonb, jsonb, jsonb, uuid) from public, anon, authenticated;
grant execute on function public.ingest_commit(uuid, jsonb, jsonb, jsonb, uuid) to service_role;
revoke execute on function public.transactions_owner_insert_lock() from public, anon, authenticated;
revoke execute on function public.transactions_source_key_write_once() from public, anon, authenticated;

