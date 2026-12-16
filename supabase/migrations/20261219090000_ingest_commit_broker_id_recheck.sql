-- Broker ingestion Phase 1, batch 5 (docs/BROKER-INGESTION-DESIGN.md §6, §9, §15).
--
-- Amends 20261218090000_ingest_commit_run_binding.sql. Adds one optional
-- parameter to ingest_commit, p_expected_id_matches: a list of
-- {portfolio_id, type, token, count}. Under the owner lock, after the existing
-- identical-row re-check, the commit refuses (stale_plan, nothing written)
-- unless each portfolio still has exactly `count` rows of that type whose
-- notes contain the broker ID token as a whole token. The CSV import passes
-- the counts its acknowledged preview was based on, which closes the
-- preview-to-confirm window for broker-ID warnings as well as identical rows.
--   - Tokens must be one of the workbooks' qualified ID formats (IBKR TID-,
--     "T212 ID ", eToro EOF / ID:), checked before use, so only literal text
--     reaches the pattern. The same rule is in src/lib/csvDuplicateWarnings.ts.
--   - The checks' portfolios join the ownership check (and a run's portfolio
--     check), so only the authorised owner's portfolios are ever counted.
-- Left out (null), the function behaves as before: every existing check,
-- write, lock and return value is unchanged. The new parameter is last, so
-- existing positional calls keep working.
--
-- Stale-plan refusals use SQLSTATE HH409 (approved 2026-12-16). They used
-- 40001 (serialization_failure), which the API layer (PostgREST) treats as
-- transient and retries automatically: through the API a deliberate refusal
-- was re-run repeatedly until the gateway timed out after 60 s, and a retry
-- could have succeeded after the caller had been told it failed. HH409 is
-- this application's own code for "the data changed since the preview" and
-- is never retried. Only the four deliberate stale-plan refusals change;
-- their conditions and messages (all containing "stale_plan") are unchanged,
-- and genuine database serialization failures keep their own code.
--
-- A new parameter changes the function's signature, so the previous version
-- is dropped and the function recreated, with the same grants.

drop function public.ingest_commit(uuid, jsonb, jsonb, jsonb, uuid);

create or replace function public.ingest_commit(
  p_user_id uuid,
  p_rows jsonb,
  p_adoptions jsonb default '[]'::jsonb,
  p_expected_identical jsonb default null,
  p_run_id uuid default null,
  p_expected_id_matches jsonb default null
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
  v_ids uuid[];
  v_transfer_ids uuid[];
  v_run public.import_runs%rowtype;
begin
  if p_user_id is null then
    raise exception 'ingest_commit: user id is required' using errcode = 'invalid_parameter_value';
  end if;
  if p_rows is null or jsonb_typeof(p_rows) <> 'array'
     or jsonb_typeof(coalesce(p_adoptions, '[]'::jsonb)) <> 'array' then
    raise exception 'ingest_commit: rows and adoptions must be JSON arrays' using errcode = 'invalid_parameter_value';
  end if;

  -- Batch 5: broker-ID expectations. Each is {portfolio_id, type, token,
  -- count}; the token must be one of the workbooks' qualified ID formats, so
  -- it is matched as literal text only (no other characters can reach the
  -- pattern below).
  if p_expected_id_matches is not null then
    if jsonb_typeof(p_expected_id_matches) <> 'array' then
      raise exception 'ingest_commit: broker ID expectations must be a JSON array' using errcode = 'invalid_parameter_value';
    end if;
    select count(*) into v_bad from jsonb_array_elements(p_expected_id_matches) m
     where jsonb_typeof(m) <> 'object'
        or coalesce(m->>'portfolio_id', '') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
        or coalesce(m->>'type', '') = ''
        or coalesce(m->>'token', '') !~ '^(TID-[0-9]+|T212 ID [A-Za-z0-9-]+|EOF[0-9]+|ID:[0-9]+)$'
        or coalesce(m->>'count', '') !~ '^[0-9]+$';
    if v_bad > 0 then
      raise exception 'ingest_commit: % invalid broker ID expectation(s)', v_bad using errcode = 'invalid_parameter_value';
    end if;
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
    union
    -- Batch 5: the portfolios of the broker-ID checks, so they too must be
    -- this user's own (and, for a run, within the run's portfolios).
    select (m->>'portfolio_id')::uuid from jsonb_array_elements(coalesce(p_expected_id_matches, '[]'::jsonb)) m
  ) x;

  -- Ownership: every one must belong to this user. Same rule the route applies.
  select count(*) into v_foreign
    from unnest(v_portfolios) pid
   where not exists (select 1 from public.portfolios p where p.id = pid and p.user_id = p_user_id);
  if v_foreign > 0 then
    raise exception 'ingest_commit: % portfolio(s) do not belong to this user', v_foreign
      using errcode = 'insufficient_privilege';
  end if;

  -- The run (batch 3b): locked before anything else is locked or written, so
  -- a concurrent "mark failed" of this run either waits for this commit and
  -- then sees its outcome, or wins first and this commit is refused here.
  -- Always run lock, then owner lock: the same order everywhere.
  if p_run_id is not null then
    select * into v_run from public.import_runs ir where ir.id = p_run_id for update;
    if not found or v_run.user_id is distinct from p_user_id or v_run.status <> 'started' then
      raise exception 'ingest_commit: run % is not an open run of this user', p_run_id
        using errcode = 'insufficient_privilege';
    end if;
    if not (v_portfolios <@ v_run.portfolio_ids) then
      raise exception 'ingest_commit: run % does not cover every portfolio written', p_run_id
        using errcode = 'insufficient_privilege';
    end if;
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
      using errcode = 'HH409';
  end if;

  -- No new key may already exist (the unique index is the final backstop).
  select count(*) into v_bad
    from jsonb_array_elements(p_rows) r
    join public.transactions t
      on t.portfolio_id = (r->>'portfolio_id')::uuid and t.source_key = r->>'source_key'
   where r ? 'source_key' and r->>'source_key' is not null;
  if v_bad > 0 then
    raise exception 'ingest_commit: stale_plan (% key(s) already imported)', v_bad
      using errcode = 'HH409';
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
        using errcode = 'HH409';
    end if;
  end if;

  -- Batch 5: the broker-ID picture must be what the caller saw, re-checked
  -- under the owner lock: per expectation, the rows of that portfolio and
  -- type whose notes contain the token as a whole token (not preceded by a
  -- letter or digit, not followed by a letter, digit or hyphen).
  if p_expected_id_matches is not null then
    select count(*) into v_bad
      from jsonb_array_elements(p_expected_id_matches) m
     where (select count(*) from public.transactions t
             where t.portfolio_id = (m->>'portfolio_id')::uuid
               and t.type = m->>'type'
               and t.notes ~ ('(^|[^A-Za-z0-9])' || (m->>'token') || '($|[^A-Za-z0-9-])'))
           <> (m->>'count')::int;
    if v_bad > 0 then
      raise exception 'ingest_commit: stale_plan (broker ID check changed for % expectation(s))', v_bad
        using errcode = 'HH409';
    end if;
  end if;

  update public.transactions t
     set source_key = a->>'source_key'
    from jsonb_array_elements(coalesce(p_adoptions, '[]'::jsonb)) a
   where t.id = (a->>'transaction_id')::uuid
     and t.source_key is null;

  with ins as (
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
    returning t.id
  )
  select coalesce(array_agg(ins.id), '{}') into v_ids from ins;

  v_inserted := cardinality(v_ids);

  if p_run_id is not null then
    -- The security TIN/TOT rows just inserted: exactly the rows the transfer
    -- step selects (selectTransferRelevantRows: type TIN/TOT, asset ticker not
    -- CASH.*; a missing asset counts as a security, as there).
    select coalesce(array_agg(t.id order by t.created_at, t.id), '{}') into v_transfer_ids
      from public.transactions t
      left join public.assets a on a.id = t.asset_id
     where t.id = any(v_ids)
       and upper(t.type) in ('TIN', 'TOT')
       and upper(coalesce(a.ticker, '')) not like 'CASH.%';

    update public.import_runs ir
       set status = case when v_inserted = 0 and jsonb_array_length(coalesce(p_adoptions, '[]'::jsonb)) = 0
                         then 'nothing_new' else 'committed' end,
           counts = ir.counts || jsonb_build_object('inserted', v_inserted,
                                                    'adopted', jsonb_array_length(coalesce(p_adoptions, '[]'::jsonb))),
           transfer_transaction_ids = v_transfer_ids
     where ir.id = p_run_id and ir.user_id = p_user_id and ir.status = 'started';
    if not found then  -- cannot happen while the run row is locked; defence in depth
      raise exception 'ingest_commit: run % is not an open run of this user', p_run_id
        using errcode = 'insufficient_privilege';
    end if;
  end if;

  return query
  select t.id, t.portfolio_id, t.asset_id, t.type, t.quantity, t.date, t.notes
    from public.transactions t
   where t.id = any(v_ids)
   order by t.created_at, t.id;
end;
$$;

revoke execute on function public.ingest_commit(uuid, jsonb, jsonb, jsonb, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.ingest_commit(uuid, jsonb, jsonb, jsonb, uuid, jsonb) to service_role;
