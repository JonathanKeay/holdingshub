-- Broker ingestion step 4, Step 4 (docs/BROKER-INGESTION-DESIGN.md §17):
-- recorded automation decisions and held-run resolution. DEV only until a
-- separately approved production step.
--
-- 1. public.automation_decisions: an ADD-ONLY record of every pause, resume
--    and held-run resolution (who, when, why, exactly what). Server-side
--    (service role) only; nobody can change or delete a decision.
--    Pause and resume decisions form ONE chain per owner and broker: each
--    names the decision it follows, and a decision can have only one
--    successor, so two simultaneous writers (the job pausing while the owner
--    resumes) can never both succeed. The chain alternates pause, resume,
--    pause, ... and starts with a pause; the latest link is the current state.
--    A resume may carry approved reconciling items (details.approvedItems):
--    the approval and the resume are one row, so they are atomic.
-- 2. import_runs: status 'resolved' (a held run whose cause was verified as
--    corrected and resolved by the owner, with a note). A resolved run never
--    counts as a successful import (it does not move the import position) and
--    no longer blocks imports into its portfolios.
-- 3. public.resolve_held_run(...): the run's change and its decision in one
--    transaction, only from 'held', only for its owner. Service role only.
--    The verification itself happens in the application before the call.

-- ---------------------------------------------------------------- 1. decisions
create table public.automation_decisions (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id),
  broker      text not null check (broker in ('IBKR', 'T212', 'ETORO')),
  kind        text not null check (kind in ('pause', 'resume', 'resolve_held_run')),
  actor       text not null check (actor in ('job', 'owner')),
  follows     uuid references public.automation_decisions(id),
  run_id      uuid references public.import_runs(id),
  reason_code text not null check (reason_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  note        text check (note is null or length(btrim(note)) between 1 and 1000),
  details     jsonb not null default '{}'::jsonb check (jsonb_typeof(details) = 'object'),
  created_at  timestamptz not null default now(),
  -- Only the owner resumes or resolves, always with a note.
  constraint automation_decisions_owner_actions check (kind = 'pause' or (actor = 'owner' and note is not null)),
  -- A resolution names its run and is not part of the pause chain.
  constraint automation_decisions_resolution_shape check (
    (kind = 'resolve_held_run') = (run_id is not null) and (kind <> 'resolve_held_run' or follows is null))
);

-- One successor per decision; one first link per owner and broker.
create unique index automation_decisions_one_successor on public.automation_decisions (follows) where follows is not null;
create unique index automation_decisions_one_root on public.automation_decisions (user_id, broker)
  where follows is null and kind in ('pause', 'resume');
create index automation_decisions_user_broker_idx on public.automation_decisions (user_id, broker, created_at desc);

-- The chain rules: a first link is a pause; a later link follows a pause or
-- resume of the same owner and broker, alternating.
create or replace function public.automation_decisions_chain_check()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  prev public.automation_decisions;
begin
  if new.kind = 'resolve_held_run' then
    return new;
  end if;
  if new.follows is null then
    if new.kind <> 'pause' then
      raise exception 'automation_decisions: the first decision must be a pause' using errcode = 'check_violation';
    end if;
    return new;
  end if;
  select * into prev from public.automation_decisions where id = new.follows;
  if not found or prev.kind not in ('pause', 'resume') or prev.user_id <> new.user_id or prev.broker <> new.broker then
    raise exception 'automation_decisions: a decision must follow a pause or resume of the same owner and broker' using errcode = 'check_violation';
  end if;
  if prev.kind = new.kind then
    raise exception 'automation_decisions: pause and resume must alternate' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

create trigger automation_decisions_chain
  before insert on public.automation_decisions
  for each row execute function public.automation_decisions_chain_check();

-- Add-only: no change or deletion, by anyone (also defends against TRUNCATE).
create or replace function public.automation_decisions_add_only()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
begin
  raise exception 'automation_decisions is add-only: decisions cannot be changed or deleted' using errcode = 'insufficient_privilege';
end;
$$;

create trigger automation_decisions_no_update_delete
  before update or delete on public.automation_decisions
  for each row execute function public.automation_decisions_add_only();
create trigger automation_decisions_no_truncate
  before truncate on public.automation_decisions
  for each statement execute function public.automation_decisions_add_only();

-- Server-side (service role) only, insert and read only. RLS on with no
-- policies is defence in depth on top of the revoke.
revoke all on public.automation_decisions from public, anon, authenticated, service_role;
grant select, insert on public.automation_decisions to service_role;
alter table public.automation_decisions enable row level security;
revoke execute on function public.automation_decisions_chain_check() from public, anon, authenticated;
revoke execute on function public.automation_decisions_add_only() from public, anon, authenticated;

-- ---------------------------------------------------------------- 2. resolved runs
alter table public.import_runs drop constraint import_runs_status_check;
alter table public.import_runs add constraint import_runs_status_check
  check (status in ('started', 'held', 'failed', 'committed', 'transfers_pending', 'complete', 'nothing_new', 'resolved'));
alter table public.import_runs add column resolved_at timestamptz;
alter table public.import_runs add column resolution_note text;
alter table public.import_runs add constraint import_runs_resolution_shape check (
  (status = 'resolved') = (resolved_at is not null)
  and (resolved_at is null) = (resolution_note is null)
  and (resolution_note is null or length(btrim(resolution_note)) between 1 and 1000));

-- ---------------------------------------------------------------- 3. resolution
create or replace function public.resolve_held_run(p_user_id uuid, p_run_id uuid, p_note text, p_details jsonb)
returns uuid
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  run public.import_runs;
  decision_id uuid;
begin
  if p_note is null or length(btrim(p_note)) = 0 then
    raise exception 'resolve_held_run: a note is required' using errcode = 'check_violation';
  end if;
  select * into run from public.import_runs where id = p_run_id and user_id = p_user_id for update;
  if not found then
    raise exception 'resolve_held_run: no such run for this owner' using errcode = 'no_data_found';
  end if;
  if run.status <> 'held' then
    raise exception 'resolve_held_run: the run is not held (status %)', run.status using errcode = 'check_violation';
  end if;
  update public.import_runs
     set status = 'resolved', resolved_at = now(), resolution_note = btrim(p_note)
   where id = p_run_id and user_id = p_user_id and status = 'held';
  insert into public.automation_decisions (user_id, broker, kind, actor, run_id, reason_code, note, details)
  values (p_user_id, run.broker, 'resolve_held_run', 'owner', p_run_id,
          case when run.error_code ~ '^[a-z][a-z0-9_]{0,63}$' then run.error_code else 'held' end,
          btrim(p_note), coalesce(p_details, '{}'::jsonb))
  returning id into decision_id;
  return decision_id;
end;
$$;

revoke execute on function public.resolve_held_run(uuid, uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.resolve_held_run(uuid, uuid, text, jsonb) to service_role;
