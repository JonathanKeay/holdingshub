-- HoldingsHub broker ingestion: read-only production check (prepared 2026-12-23).
--
-- ONE SELECT statement: it cannot change anything. Pure ASCII, so it can be pasted into
-- the Supabase dashboard SQL editor, which shows only the last result. It works on the
-- current production schema and after the six ingestion migrations alike.
-- Output: one table (section, item, value). Download it as CSV and copy the file to DEV.
-- It prints no keys, passwords, e-mail addresses, transaction notes or full account
-- numbers (U-numbers are shortened to their last three digits).
--
-- Sections
--  1 database        server version, time of the check
--  2 history         migration history: version, name, statement count, md5 of statements
--  3 objects         ingestion objects present (tables, columns, functions, triggers)
--  4 portfolios      id, name, import name, account reference, baseline (masked)
--  5 transactions    per portfolio: count, dates, latest created_at, two checksums
--                    (content: without ids/created_at/source_key, assets by ticker)
--  6 since-align     per portfolio: rows created since 26-09-2026 (after the 25-09 alignment)
--  7 new-rows        every transaction created since 26-09-2026 (no notes, notes md5 only)
--  8 ibkr-after      IBKR rows dated after 25-09-2026, by portfolio and type
--  9 pre-c15         IBKR rows still in the pre-C15 zero shape (DEV corrected 134 + 8)
-- 10 trigger-check   BUY/SELL rows mirror_settle_to_cash would alter on update (expect 0)
-- 11 cash            cash_balances per portfolio and currency
-- 12 assets          count, checksum, presence of the assets the deployment needs
-- 13 other-tables    transfers, asset_aliases, users, ingestion tables (row counts)
-- 14 functions       md5 of every public function definition
-- 15 totals          all transactions: count and checksums
with
mask_p as (
  select p.id, p.user_id, p.base_currency,
         regexp_replace(p.name, 'U[0-9]*([0-9]{3})', 'U...\1', 'g') as name,
         regexp_replace(coalesce(to_jsonb(p) ->> 'import_name', '-'), 'U[0-9]*([0-9]{3})', 'U...\1', 'g') as import_name,
         regexp_replace(coalesce(to_jsonb(p) ->> 'broker_account_ref', '-'), 'U[0-9]*([0-9]{3})', 'U...\1', 'g') as account_ref,
         coalesce(to_jsonb(p) ->> 'ingest_baseline', '-') as baseline,
         coalesce(to_jsonb(p) ->> 'import_name', p.name) as key_name
  from public.portfolios p
),
tx as (
  select t.id, t.portfolio_id, t.created_at, t.date, t.type, a.ticker,
         (to_jsonb(t) - 'source_key')::text as full_row,
         ((to_jsonb(t) - 'id' - 'created_at' - 'source_key' - 'asset_id' - 'portfolio_id')
            || jsonb_build_object('ticker', a.ticker))::text as content,
         (to_jsonb(t) ->> 'source_key') is not null as keyed,
         t.quantity, t.price, t.fee, t.gbp_value, t.cash_value, t.cash_ccy, t.cash_fx_to_portfolio,
         t.settle_value, t.settle_ccy, t.split_factor, t.notes
  from public.transactions t left join public.assets a on a.id = t.asset_id
),
ibkr as (select id from mask_p where key_name ilike 'IBKR%'),
lines(section, item, value) as (
  select 1, 'server_version', version()
  union all select 1, 'checked_at_utc', to_char(now() at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS')
  union all select 1, 'database', current_database()

  union all select 2, version, name || ' | statements ' || coalesce(array_length(statements, 1), 0)
                 || ' | md5 ' || coalesce(md5(array_to_string(statements, E'\n--SEP--\n')), '-')
  from supabase_migrations.schema_migrations

  union all select 3, 'table ' || n, case when to_regclass('public.' || n) is null then 'absent' else 'present' end
  from unnest(array['import_runs', 'import_acknowledgements', 'automation_decisions', 'transfers', 'asset_aliases']) n
  union all select 3, 'column ' || c, case when exists (select 1 from information_schema.columns
      where table_schema = 'public' and table_name || '.' || column_name = c) then 'present' else 'absent' end
  from unnest(array['transactions.source_key', 'portfolios.broker_account_ref', 'portfolios.ingest_baseline',
                    'portfolios.import_name', 'import_runs.resolved_at']) c
  union all select 3, 'function ' || f, coalesce((select string_agg(p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')', '; ')
      from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = f), 'absent')
  from unnest(array['ingest_commit', 'ledger_fingerprint', 'resolve_held_run', 'portfolio_import_key',
                    'transactions_owner_insert_lock', 'transactions_source_key_write_once']) f
  union all select 3, 'trigger ' || g, coalesce((select string_agg(tgrelid::regclass::text, '; ') from pg_trigger
      where tgname = g and not tgisinternal), 'absent')
  from unnest(array['mirror_settle_to_cash', 'transactions_owner_insert_lock', 'transactions_source_key_write_once']) g

  union all select 4, id::text, name || ' | import_name ' || import_name || ' | ' || base_currency
                 || ' | account_ref ' || account_ref || ' | baseline ' || baseline
  from mask_p

  union all select 5, p.id::text || ' ' || p.key_name_masked, count(x.id) || ' rows | dates ' || coalesce(min(x.date)::text, '-') || '..' || coalesce(max(x.date)::text, '-')
                 || ' | last created ' || coalesce(to_char(max(x.created_at) at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS'), '-')
                 || ' | keyed ' || count(*) filter (where x.keyed)
                 || ' | content md5 ' || coalesce(md5(string_agg(x.content, '|' order by x.content)), '-')
                 || ' | row md5 ' || coalesce(md5(string_agg(x.full_row, '|' order by x.id)), '-')
  from (select id, key_name, regexp_replace(key_name, 'U[0-9]*([0-9]{3})', 'U...\1', 'g') as key_name_masked from mask_p) p
  left join tx x on x.portfolio_id = p.id group by p.id, p.key_name_masked

  union all select 6, p.id::text, count(x.id) filter (where x.created_at >= '2026-09-26') || ' rows created since 2026-09-26'
                 || ' | content md5 of earlier rows '
                 || coalesce(md5(string_agg(x.content, '|' order by x.content) filter (where x.created_at < '2026-09-26')), '-')
  from mask_p p left join tx x on x.portfolio_id = p.id group by p.id

  union all select 7, to_char(x.created_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || ' ' || x.id,
                 x.portfolio_id || ' | ' || x.date || ' | ' || x.type || ' | ' || coalesce(x.ticker, '-')
                 || ' | qty ' || coalesce(x.quantity::text, '-') || ' | price ' || coalesce(x.price::text, '-')
                 || ' | fee ' || coalesce(x.fee::text, '-') || ' | gbp ' || coalesce(x.gbp_value::text, '-')
                 || ' | cash ' || coalesce(x.cash_value::text, '-') || ' ' || coalesce(x.cash_ccy, '-')
                 || ' | fx ' || coalesce(x.cash_fx_to_portfolio::text, '-')
                 || ' | settle ' || coalesce(x.settle_value::text, '-') || ' ' || coalesce(x.settle_ccy, '-')
                 || ' | split ' || coalesce(x.split_factor::text, '-') || ' | keyed ' || x.keyed
                 || ' | notes md5 ' || coalesce(left(md5(x.notes), 12), '-')
  from tx x where x.created_at >= '2026-09-26'

  union all select 8, x.portfolio_id || ' ' || x.type, count(*) || ' rows | dates ' || min(x.date) || '..' || max(x.date)
  from tx x where x.portfolio_id in (select id from ibkr) and x.date > '2026-09-25' group by x.portfolio_id, x.type

  union all select 9, x.portfolio_id || ' ' || x.type,
                 'cash_fx_to_portfolio = 0: ' || count(*) filter (where x.cash_fx_to_portfolio = 0)
                 || ' | cash_value = 0: ' || count(*) filter (where x.cash_value = 0)
  from tx x where x.portfolio_id in (select id from ibkr)
  group by x.portfolio_id, x.type
  having count(*) filter (where x.cash_fx_to_portfolio = 0) + count(*) filter (where x.cash_value = 0) > 0

  union all select 10, 'buy_sell_rows_altered_by_update',
                 (select count(*) from public.transactions where upper(type) in ('BUY', 'SELL')
                   and ((cash_value is null and settle_value is not null) or (cash_ccy is null and settle_ccy is not null)))::text

  union all select 11, c.portfolio_id || ' ' || c.currency, c.balance::text from public.cash_balances c

  union all select 12, 'assets', count(*) || ' rows | md5 ' || md5(string_agg(a.ticker || ':' || coalesce(a.currency, '-'), '|' order by a.ticker, a.currency))
  from public.assets a
  union all select 12, 'asset ' || k, coalesce((select string_agg(a.id || ' ' || coalesce(a.currency, '-') || ' ' || coalesce(a.status, '-'), '; ')
      from public.assets a where a.ticker = k), 'absent')
  from unnest(array['EL', 'SNDK', 'META', 'NFLX', 'FXM']) k

  union all select 13, 'transfers', count(*) || ' rows | md5 ' || coalesce(md5(string_agg(
      (to_jsonb(t) - 'id' - 'created_at' - 'updated_at' - 'out_transaction_id' - 'in_transaction_id' - 'asset_id' - 'notes' - 'linked_at')::text, '|'
      order by (to_jsonb(t) - 'id' - 'created_at' - 'updated_at' - 'out_transaction_id' - 'in_transaction_id' - 'asset_id' - 'notes' - 'linked_at')::text)), '-')
  from public.transfers t
  union all select 13, 'asset_aliases', count(*)::text from public.asset_aliases
  union all select 13, 'auth.users', count(*)::text from auth.users
  union all select 13, 'table ' || n, case when to_regclass('public.' || n) is null then 'absent' else
      (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from public.%I', n), false, true, '')))[1]::text || ' rows' end
  from unnest(array['import_runs', 'import_acknowledgements', 'automation_decisions']) n

  union all select 14, p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')', md5(pg_get_functiondef(p.oid))
  from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind = 'f'

  union all select 15, 'transactions', count(*) || ' rows | keyed ' || count(*) filter (where keyed)
                 || ' | content md5 ' || md5(string_agg(content, '|' order by content))
                 || ' | row md5 ' || md5(string_agg(full_row, '|' order by id))
  from tx
  union all select 15, 'transactions created before 2026-09-26', count(*) || ' rows | content md5 '
                 || coalesce(md5(string_agg(content, '|' order by content)), '-')
  from tx where created_at < '2026-09-26'
)
select section, item, value from lines order by section, item;
