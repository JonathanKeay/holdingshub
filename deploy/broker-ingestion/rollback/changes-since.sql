-- HoldingsHub broker ingestion: what changed since a backup (read-only; prepared 2026-12-23).
--
-- Used BEFORE any database restore is even considered, so that no transaction entered
-- since the backup is silently lost. ONE SELECT statement, pure ASCII; paste into the
-- Supabase dashboard SQL editor and download the result as CSV (keep it: it is the export
-- needed to re-enter anything after a restore; it holds full rows, including notes).
--
-- Edit the one timestamp below to the time the backup was taken (UTC), then run it on
-- production. Run it unchanged on the restored backup too (rehearsal/stack.sh psql -f):
-- there the "created since" part is empty and every bucket checksum should be the same.
-- A bucket whose checksum differs holds an edited or deleted row (transactions have no
-- updated_at column, so only this comparison reveals edits and deletions).
--
-- Output (kind, item, value):
--   created   every row created since the backup, as JSON (transactions, transfers,
--             assets, asset_aliases, portfolios, ingestion tables if present)
--   changed   cash_balances, settings and transfers updated since the backup
--   bucket    transactions created BEFORE the backup, per portfolio and year:
--             count and checksum of id + full row (source_key excluded, so adopting a
--             key is not an edit), for comparison with the restored backup
with params as (select timestamptz '2026-12-24 09:00:00+00' as since),
lines(kind, item, value) as (
  select 'created', 'transactions ' || to_char(t.created_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || ' ' || t.id, to_jsonb(t)::text
  from public.transactions t, params where t.created_at >= params.since
  union all select 'created', 'transfers ' || t.id, to_jsonb(t)::text from public.transfers t, params where t.created_at >= params.since
  union all select 'created', 'assets ' || a.ticker, to_jsonb(a)::text from public.assets a, params where a.created_at >= params.since
  union all select 'created', 'asset_aliases ' || a.alias, to_jsonb(a)::text from public.asset_aliases a, params where a.created_at >= params.since
  union all select 'created', 'portfolios ' || p.id, (to_jsonb(p) - 'name' - 'import_name' - 'broker_account_ref')::text
  from public.portfolios p, params where p.created_at >= params.since
  union all select 'created', n || ' rows since backup', case when to_regclass('public.' || n) is null then 'table absent' else
      (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from public.%I where %I >= %L', n,
        case n when 'import_acknowledgements' then 'acknowledged_at' else 'created_at' end, (select since from params)), false, true, '')))[1]::text end
  from unnest(array['import_runs', 'import_acknowledgements', 'automation_decisions']) n

  union all select 'changed', 'cash_balances ' || c.portfolio_id || ' ' || c.currency, c.balance::text || ' at ' || c.updated_at
  from public.cash_balances c, params where c.updated_at >= params.since
  union all select 'changed', 'settings ' || s.user_id, 'updated ' || s.updated_at from public.settings s, params where s.updated_at >= params.since
  union all select 'changed', 'transfers ' || t.id, to_jsonb(t)::text from public.transfers t, params
  where t.updated_at >= params.since and t.created_at < params.since

  union all select 'bucket', t.portfolio_id || ' ' || extract(year from t.date)::int, count(*) || ' rows | md5 '
      || md5(string_agg(t.id || ':' || md5((to_jsonb(t) - 'source_key')::text), '|' order by t.id))
  from public.transactions t, params where t.created_at < params.since group by t.portfolio_id, extract(year from t.date)
  union all select 'bucket', 'transfers', count(*) || ' rows | md5 '
      || coalesce(md5(string_agg(t.id || ':' || md5(to_jsonb(t)::text), '|' order by t.id)), '-')
  from public.transfers t, params where t.created_at < params.since
)
select kind, item, value from lines order by kind, item;
