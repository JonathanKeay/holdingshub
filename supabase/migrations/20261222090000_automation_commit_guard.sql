-- Broker ingestion step 4, Step 5 (docs/BROKER-INGESTION-DESIGN.md §17):
-- atomic guard for AUTOMATED imports. DEV only until a separately approved
-- production step. Approved by the user 2026-12-22.
--
-- Problem. The per-owner lock (foundation migration, section 4) is taken by
-- inserts into transactions and by ingest_commit only. Edits and deletes of
-- transactions, transfers, assets, aliases and pause/resume decisions do not
-- take it. An automated import checks (pre-import reconciliation) and then
-- commits; without a guard, a pause or a change to the accounting data could
-- land between the two.
--
-- 1. public.ledger_fingerprint(user, portfolios): SHA-256 of every input the
--    accounting engine, the import planner and the IBKR reconciliation read
--    from the database for those portfolios:
--      - the owner's portfolios that are given or broker-linked (all columns;
--        a newly linked portfolio changes the import scope);
--      - every transaction of the given portfolios (all columns);
--      - every transfer linked to one of them (all columns);
--      - every asset (accounting columns: id, ticker, name, currency,
--        resolved_ticker, price_multiplier, status, delisted_at; not logo_url,
--        domain, created_at or the price-resolution bookkeeping columns
--        last_failed_resolved_ticker / resolution_attempted_at, which none of
--        them read);
--      - every asset alias (all columns).
--    Not included, by design: fx_rates (used only to fill new rows' values,
--    which the plan fingerprint binds and the commit writes exactly; the
--    reconciliation uses the broker's own rates from the control report).
--    Read-only (STABLE). Service role only; every given portfolio must
--    belong to the given user, otherwise it refuses (insufficient_privilege).
--
-- 2. ingest_commit gains one optional argument, p_automation:
--      {"decision_head": <uuid or null>, "ledger_fingerprint": <sha256 hex>}
--    Required for a run whose origin is 'automated' (refused without it);
--    allowed only with such a run. After the run lock and the owner lock, and
--    before any check or write, it:
--      a. locks portfolios, transfers, assets and asset_aliases in SHARE mode
--         (no insert, update or delete of any of them can land until this
--         transaction ends; readers are not blocked), then row-locks every
--         transaction of the run's portfolios (edits and deletes wait; inserts
--         are already excluded by the owner lock);
--      b. refuses (HH409 "automation_paused") if the latest pause/resume
--         decision of this owner and the run's broker is a pause, and
--         (HH409 "automation_state_changed") if it is not the decision the
--         caller checked;
--      c. refuses (HH409 "ledger_changed") if ledger_fingerprint of the run's
--         portfolios differs from the one the pre-import reconciliation used.
--    After the writes it records {"ledger": {"version", "before", "after"}}
--    on the run, in the same transaction ("after" = the fingerprint of the
--    data exactly as committed). Lock order everywhere: run row, owner lock,
--    table locks, transaction rows (the existing order, extended).
--    Without p_automation (every manual and CSV import) nothing changes:
--    same checks, writes, locks, return value and grants.
--
-- 3. Trigger on automation_decisions: every insert takes the same owner
--    lock first, so a pause or resume either lands before an automated
--    commit (which then refuses) or waits until that commit has finished.

-- ---------------------------------------------------------------- 1. fingerprint
create or replace function public.ledger_fingerprint(p_user_id uuid, p_portfolio_ids uuid[])
returns jsonb
language plpgsql
stable
security invoker
set search_path = public, pg_temp
as $$
declare
  v_ids uuid[];
  v_owned int;
  v_text text;
  v_counts jsonb;
begin
  if p_user_id is null or p_portfolio_ids is null or cardinality(p_portfolio_ids) = 0
     or array_position(p_portfolio_ids, null) is not null then
    raise exception 'ledger_fingerprint: a user and at least one portfolio are required' using errcode = 'invalid_parameter_value';
  end if;
  select array_agg(distinct x order by x) into v_ids from unnest(p_portfolio_ids) x;
  select count(*) into v_owned from public.portfolios p where p.id = any(v_ids) and p.user_id = p_user_id;
  if v_owned <> cardinality(v_ids) then
    raise exception 'ledger_fingerprint: % portfolio(s) do not belong to this user', cardinality(v_ids) - v_owned
      using errcode = 'insufficient_privilege';
  end if;

  with
    pf as (select p.* from public.portfolios p
            where p.user_id = p_user_id and (p.id = any(v_ids) or p.broker_account_ref is not null)),
    tx as (select t.* from public.transactions t where t.portfolio_id = any(v_ids)),
    tr as (select r.* from public.transfers r
            where r.out_transaction_id in (select id from tx) or r.in_transaction_id in (select id from tx)),
    ac as (select a.id, a.ticker, a.name, a.currency, a.resolved_ticker, a.price_multiplier, a.status, a.delisted_at
             from public.assets a),
    al as (select x.* from public.asset_aliases x)
  select
    'holdingshub-ledger-fingerprint-v1'
    || E'\nportfolios ' || v_ids::text
    || E'\n[portfolios]\n'    || coalesce((select string_agg(row_to_json(pf)::text, E'\n' order by pf.id) from pf), '')
    || E'\n[transactions]\n'  || coalesce((select string_agg(row_to_json(tx)::text, E'\n' order by tx.id) from tx), '')
    || E'\n[transfers]\n'     || coalesce((select string_agg(row_to_json(tr)::text, E'\n' order by tr.id) from tr), '')
    || E'\n[assets]\n'        || coalesce((select string_agg(row_to_json(ac)::text, E'\n' order by ac.id) from ac), '')
    || E'\n[asset_aliases]\n' || coalesce((select string_agg(row_to_json(al)::text, E'\n' order by al.id) from al), ''),
    jsonb_build_object(
      'portfolios', (select count(*) from pf), 'transactions', (select count(*) from tx),
      'transfers', (select count(*) from tr), 'assets', (select count(*) from ac), 'aliases', (select count(*) from al))
  into v_text, v_counts;

  return jsonb_build_object('version', 1, 'sha256', encode(sha256(convert_to(v_text, 'UTF8')), 'hex')) || v_counts;
end;
$$;

revoke execute on function public.ledger_fingerprint(uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.ledger_fingerprint(uuid, uuid[]) to service_role;

-- ---------------------------------------------------------------- 2. ingest_commit
-- The previous signature is replaced (an overload with a defaulted argument
-- would make every existing call ambiguous). Existing calls pass named
-- arguments without p_automation and resolve to this function unchanged.
drop function public.ingest_commit(uuid, jsonb, jsonb, jsonb, uuid, jsonb);

create function public.ingest_commit(
  p_user_id uuid,
  p_rows jsonb,
  p_adoptions jsonb default '[]'::jsonb,
  p_expected_identical jsonb default null,
  p_run_id uuid default null,
  p_expected_id_matches jsonb default null,
  p_automation jsonb default null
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
  v_before jsonb;
  v_adopted int;
  -- Step 5: automated guard
  v_heads int;
  v_head_id uuid;
  v_head_kind text;
  v_fp_before text;
begin
  if p_user_id is null then
    raise exception 'ingest_commit: user id is required' using errcode = 'invalid_parameter_value';
  end if;
  if p_rows is null or jsonb_typeof(p_rows) <> 'array'
     or jsonb_typeof(coalesce(p_adoptions, '[]'::jsonb)) <> 'array' then
    raise exception 'ingest_commit: rows and adoptions must be JSON arrays' using errcode = 'invalid_parameter_value';
  end if;

  -- Step 5: the automated guard's shape.
  if p_automation is not null then
    if jsonb_typeof(p_automation) <> 'object'
       or coalesce(p_automation->>'ledger_fingerprint', '') !~ '^[0-9a-f]{64}$'
       or not (p_automation ? 'decision_head')
       or not (jsonb_typeof(p_automation->'decision_head') = 'null'
               or coalesce(p_automation->>'decision_head', '') ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$') then
      raise exception 'ingest_commit: invalid automation guard' using errcode = 'invalid_parameter_value';
    end if;
    if p_run_id is null then
      raise exception 'ingest_commit: an automation guard needs a run' using errcode = 'invalid_parameter_value';
    end if;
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
    -- Step 5: an automated run commits only with the guard; the guard only for an automated run.
    if (v_run.origin = 'automated') <> (p_automation is not null) then
      raise exception 'ingest_commit: an automated run requires the automation guard, and only an automated run may carry it'
        using errcode = 'insufficient_privilege';
    end if;
  end if;

  -- The owner lock: no other insert for this owner can interleave.
  perform pg_advisory_xact_lock(hashtextextended('holdingshub.owner.' || p_user_id::text, 0));

  -- Step 5: the automated guard, under the owner lock and before any other
  -- check or write. See the header (2a-2c).
  if p_automation is not null then
    lock table public.portfolios, public.transfers, public.assets, public.asset_aliases in share mode;
    perform 1 from public.transactions t
     where t.portfolio_id = any(v_run.portfolio_ids)
     order by t.id
       for update;

    select count(*) into v_heads
      from public.automation_decisions d
     where d.user_id = p_user_id and d.broker = v_run.broker and d.kind in ('pause', 'resume')
       and not exists (select 1 from public.automation_decisions s where s.follows = d.id);
    if v_heads > 1 then
      raise exception 'ingest_commit: automation_state_changed (the decision chain has % heads)', v_heads using errcode = 'HH409';
    end if;
    select d.id, d.kind into v_head_id, v_head_kind
      from public.automation_decisions d
     where d.user_id = p_user_id and d.broker = v_run.broker and d.kind in ('pause', 'resume')
       and not exists (select 1 from public.automation_decisions s where s.follows = d.id);
    if v_head_kind = 'pause' then
      raise exception 'ingest_commit: automation_paused (automation is paused; nothing was written)' using errcode = 'HH409';
    end if;
    if v_head_id is distinct from nullif(p_automation->>'decision_head', '')::uuid then
      raise exception 'ingest_commit: automation_state_changed (a pause or resume was recorded after the check; nothing was written)'
        using errcode = 'HH409';
    end if;

    v_fp_before := public.ledger_fingerprint(p_user_id, v_run.portfolio_ids)->>'sha256';
    if v_fp_before is distinct from p_automation->>'ledger_fingerprint' then
      raise exception 'ingest_commit: ledger_changed (the accounting data changed after the pre-import reconciliation; nothing was written)'
        using errcode = 'HH409';
    end if;
  end if;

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

  -- Batch 2b: every column except source_key, before the update.
  select coalesce(jsonb_object_agg(t.id::text, to_jsonb(t) - 'source_key'), '{}'::jsonb) into v_before
    from public.transactions t
   where t.id in (select (a->>'transaction_id')::uuid
                    from jsonb_array_elements(coalesce(p_adoptions, '[]'::jsonb)) a);

  update public.transactions t
     set source_key = a->>'source_key'
    from jsonb_array_elements(coalesce(p_adoptions, '[]'::jsonb)) a
   where t.id = (a->>'transaction_id')::uuid
     and t.source_key is null;
  get diagnostics v_adopted = row_count;

  -- Batch 2b: adoption writes source_key and nothing else (triggers included).
  select count(*) into v_bad
    from jsonb_array_elements(coalesce(p_adoptions, '[]'::jsonb)) a
    left join public.transactions t on t.id = (a->>'transaction_id')::uuid
   where t.id is null
      or t.source_key is distinct from a->>'source_key'
      or (to_jsonb(t) - 'source_key') is distinct from v_before->(t.id::text);
  if v_bad > 0 or v_adopted <> jsonb_array_length(coalesce(p_adoptions, '[]'::jsonb)) then
    raise exception 'ingest_commit: adoption_changed_row (% of % adoption(s) would change more than source_key, or were not applied exactly once); nothing was written',
      greatest(v_bad, jsonb_array_length(coalesce(p_adoptions, '[]'::jsonb)) - v_adopted), jsonb_array_length(coalesce(p_adoptions, '[]'::jsonb))
      using errcode = 'HH409';
  end if;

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

    -- Step 5: the fingerprint before (checked above) and after (the data
    -- exactly as committed), recorded in the same transaction.
    if p_automation is not null then
      update public.import_runs ir
         set reconciliation = coalesce(ir.reconciliation, '{}'::jsonb) || jsonb_build_object('ledger', jsonb_build_object(
               'version', 1, 'before', v_fp_before,
               'after', public.ledger_fingerprint(p_user_id, v_run.portfolio_ids)->>'sha256'))
       where ir.id = p_run_id and ir.user_id = p_user_id;
    end if;
  end if;

  return query
  select t.id, t.portfolio_id, t.asset_id, t.type, t.quantity, t.date, t.notes
    from public.transactions t
   where t.id = any(v_ids)
   order by t.created_at, t.id;
end;
$$;

revoke execute on function public.ingest_commit(uuid, jsonb, jsonb, jsonb, uuid, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.ingest_commit(uuid, jsonb, jsonb, jsonb, uuid, jsonb, jsonb) to service_role;

-- ---------------------------------------------------------------- 3. decisions take the owner lock
-- Named so that it fires before automation_decisions_chain (triggers of the
-- same kind fire in name order): the lock is held before the chain is read.
create or replace function public.automation_decisions_owner_lock()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('holdingshub.owner.' || new.user_id::text, 0));
  return new;
end;
$$;

create trigger automation_decisions_a_owner_lock
  before insert on public.automation_decisions
  for each row execute function public.automation_decisions_owner_lock();

revoke execute on function public.automation_decisions_owner_lock() from public, anon, authenticated;

notify pgrst, 'reload schema';
