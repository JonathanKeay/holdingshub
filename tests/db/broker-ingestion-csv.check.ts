// DEV database checks for broker ingestion Phase 1, batch 5: CSV duplicate
// warnings, acknowledgement and confirm through ingest_commit, and stale-plan
// refusals (SQLSTATE HH409) through the real API for both the CSV and the
// native path
// (src/lib/importTransactions.ts, src/lib/csvDuplicateWarnings.ts and
// migration 20261219090000_ingest_commit_broker_id_recheck.sql).
//
// LOCAL DEV DATABASE ONLY. Refuses to run unless the configured Supabase URL
// is local. Uses the real ingest_commit, owner lock and transfer recording
// through the service-role client, exactly as the import route does, and
// (section E) the real HTTP API of a locally running Next.js server.
//
// Synthetic data only: throwaway users, portfolios and assets (ZZB5*),
// committed for the duration of the run and ALL removed at the end, also on
// failure. Existing rows are never read for content or changed.
//
// Run (from the repo root, with the local Next.js server on LIVE_APP_ORIGIN
// or http://127.0.0.1:3000 for section E):
//   npx tsx tests/db/broker-ingestion-csv.check.ts
// Prints "BROKER INGESTION CSV CHECKS PASSED"; exits 1 on any failure.

import { readFileSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
// The import module (and the session helper) read Supabase settings when
// loaded, so they are imported in main(), after .env.local is loaded below.
type ImportModule = typeof import('@/lib/importTransactions');
type SessionModule = typeof import('../integration/helpers/liveAppSession');
let importTransactionsCsv: ImportModule['importTransactionsCsv'];
let notesContainToken: (typeof import('@/lib/csvDuplicateWarnings'))['notesContainToken'];
let live: SessionModule;
let confirmIngest: (typeof import('@/lib/ingest/commit'))['confirmIngest'];
let loadPlanContext: (typeof import('@/lib/ingest/commit'))['loadPlanContext'];
let planIngest: (typeof import('@/lib/ingest/plan'))['planIngest'];

const CONTAINER = 'supabase_db_holdingshub';
const U = '00000000-0000-0000-0000-00000b5c0001';
const U2 = '00000000-0000-0000-0000-00000b5c0002';
const P1 = '00000000-0000-0000-0000-00000b5c00a1';
const P2 = '00000000-0000-0000-0000-00000b5c00a2';
const PO = '00000000-0000-0000-0000-00000b5c00b1';
const PE = '00000000-0000-0000-0000-00000b5c00e1';
const SEC = '00000000-0000-0000-0000-00000b5c00f1';
const CASH = '00000000-0000-0000-0000-00000b5c00f2';
const E2E_EMAIL = 'b5-csv-e2e@example.invalid';
const PIDS = `'${P1}','${P2}','${PO}','${PE}'`;

// ---------------------------------------------------------------- plumbing

function env(): Record<string, string> {
  return Object.fromEntries(readFileSync('.env.local', 'utf8').split('\n')
    .filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).replace(/^"|"$/g, '')]));
}
const e = env();
for (const [k, v] of Object.entries(e)) if (process.env[k] === undefined) process.env[k] = v;
const URL_ = e.SUPABASE_URL || e.NEXT_PUBLIC_SUPABASE_URL;
if (!/^https?:\/\/(localhost|127\.0\.0\.1|172\.16\.20\.223)(:\d+)?\/?$/.test(URL_ ?? '')) {
  console.error('Refusing to run: the Supabase URL is not the local DEV stack.');
  process.exit(1);
}
const sb: SupabaseClient = createClient(URL_, e.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });

function sql(q: string): string {
  return execFileSync('docker', ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-At', '-q'],
    { input: q, encoding: 'utf8' }).trim();
}
/** A psql session in the background; resolves with its output (errors included). */
function session(name: string, q: string): Promise<string> {
  return new Promise((resolve) => {
    const p = spawn('docker', ['exec', '-i', '-e', `PGAPPNAME=${name}`, CONTAINER, 'psql', '-U', 'postgres', '-d', 'postgres', '-At', '-q']);
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('close', () => resolve(out));
    p.stdin.end(q);
  });
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Waits until the named session holds an advisory lock (docker exec can take a moment to start). */
async function untilLockHeld(name: string) {
  for (let i = 0; i < 100; i++) {
    if (sql(`select count(*) from pg_locks l join pg_stat_activity a on a.pid = l.pid where l.locktype = 'advisory' and l.granted and a.application_name = '${name}'`) === '1') return;
    await sleep(100);
  }
  throw new Error(`session ${name} never took its lock`);
}

let failed = 0;
function check(label: string, ok: boolean, detail = '') {
  if (ok) console.log(`ok: ${label}`);
  else { failed += 1; console.log(`FAILED: ${label}${detail ? ` — ${detail}` : ''}`); }
}

/** The service-role client with ingest_commit wrapped (e.g. another write landing just before it). */
function withRpc(wrap: (args: any, real: (a: any) => Promise<any>) => Promise<any>): SupabaseClient {
  const real = (a: any) => sb.rpc('ingest_commit', a) as unknown as Promise<any>;
  return new Proxy(sb, { get: (t, k) => (k === 'rpc' ? (_n: string, a: any) => wrap(a, real) : (t as any)[k]) }) as SupabaseClient;
}

const form = (o: Record<string, string> = {}) => ({ get: (k: string) => (k in o ? o[k] : null) });
const COLUMNS = ['portfolio', 'ticker', 'transaction_type', 'date_time', 'quantity', 'price', 'fee', 'fxrate', 'cash_value', 'notes'];
const csvOf = (rows: Array<Record<string, string | number>>) =>
  [COLUMNS.join(','), ...rows.map((r) => COLUMNS.map((c) => `"${String(r[c] ?? '').replace(/"/g, '""')}"`).join(','))].join('\n');

async function previewCsv(csvText: string, userId = U, supabase = sb) {
  return importTransactionsCsv({ supabase, userId, stage: 'preview', csvText, formData: form() });
}
async function confirmCsv(csvText: string, fingerprint: string, opts: { ack?: boolean; userId?: string; supabase?: SupabaseClient } = {}) {
  return importTransactionsCsv({
    supabase: opts.supabase ?? sb, userId: opts.userId ?? U, stage: 'confirm', csvText,
    formData: form({ confirmedTickers: '[]', warningFingerprint: fingerprint, ...(opts.ack ? { acknowledgeWarnings: 'true' } : {}) }),
  });
}
const count = (pid: string, extra = '') => Number(sql(`select count(*) from public.transactions where portfolio_id = '${pid}' ${extra}`));
const wipe = (pid: string) => sql(`delete from public.transfers where in_transaction_id in (select id from public.transactions where portfolio_id = '${pid}')
    or out_transaction_id in (select id from public.transactions where portfolio_id = '${pid}');
  delete from public.transactions where portfolio_id = '${pid}';`);

const ROWS = (portfolio: string) => [
  { portfolio, ticker: 'ZZB5SEC', transaction_type: 'BUY', date_time: '2026-03-02', quantity: 10, price: 1.5, fee: 1, cash_value: 16, notes: 'ZZB5 | Buy : TID-9001' },
  { portfolio, ticker: 'CASH.ZZB5', transaction_type: 'DEP', date_time: '2026-03-02', quantity: 1, price: 100, fee: 0, cash_value: 100, notes: 'CASH | Deposit | T212 ID 11111111-2222-3333-4444-555555555555' },
  { portfolio, ticker: 'ZZB5SEC', transaction_type: 'SELL', date_time: '2026-03-03', quantity: 4, price: 2, fee: 0.5, cash_value: 7.5, notes: 'eToro | Close | ID:777' },
  { portfolio, ticker: 'CASH.ZZB5', transaction_type: 'INT', date_time: '2026-03-04', quantity: 1, price: 0.37, fee: 0, cash_value: 0.37, notes: '' },
  { portfolio, ticker: 'CASH.ZZB5', transaction_type: 'INT', date_time: '2026-03-04', quantity: 1, price: 0.37, fee: 0, cash_value: 0.37, notes: '' },
];
const STORED_COLS = 'asset_id, type, date, quantity, price, fee, cash_value, cash_ccy, settle_value, settle_ccy, cash_fx_to_portfolio, notes, split_factor, source_key';

function cleanup() {
  sql(`delete from public.transfers where in_transaction_id in (select id from public.transactions where portfolio_id in (${PIDS}) or portfolio_id in (select id from public.portfolios where user_id in (select id from auth.users where email = '${E2E_EMAIL}')))
          or out_transaction_id in (select id from public.transactions where portfolio_id in (${PIDS}) or portfolio_id in (select id from public.portfolios where user_id in (select id from auth.users where email = '${E2E_EMAIL}')));
       delete from public.transactions where portfolio_id in (${PIDS}) or portfolio_id in (select id from public.portfolios where user_id in (select id from auth.users where email = '${E2E_EMAIL}'));
       delete from public.import_runs where user_id in ('${U}','${U2}');
       delete from public.portfolios where id in (${PIDS}) or user_id in (select id from auth.users where email = '${E2E_EMAIL}');
       delete from public.settings where user_id in (select id from auth.users where email = '${E2E_EMAIL}' or id in ('${U}','${U2}'));
       delete from public.assets where id in ('${SEC}','${CASH}');
       delete from auth.users where id in ('${U}','${U2}') or email = '${E2E_EMAIL}';`);
}

// ---------------------------------------------------------------- checks

async function main() {
  ({ importTransactionsCsv } = await import('@/lib/importTransactions'));
  ({ notesContainToken } = await import('@/lib/csvDuplicateWarnings'));
  live = await import('../integration/helpers/liveAppSession');
  ({ confirmIngest, loadPlanContext } = await import('@/lib/ingest/commit'));
  ({ planIngest } = await import('@/lib/ingest/plan'));
  const APP_ORIGIN = live.APP_ORIGIN;
  cleanup();
  sql(`insert into auth.users (id, aud, role, email) values ('${U}','authenticated','authenticated','b5-csv-check@example.invalid'),
                                                            ('${U2}','authenticated','authenticated','b5-csv-check2@example.invalid');
       insert into public.portfolios (id, name, base_currency, user_id) values
         ('${P1}','ZZB5 CSV ONE','GBP','${U}'), ('${P2}','ZZB5 CSV TWO','GBP','${U}'), ('${PO}','ZZB5 OTHER','GBP','${U2}');
       insert into public.assets (id, ticker, name, currency) values
         ('${SEC}','ZZB5SEC','ZZB5 security','GBP'), ('${CASH}','CASH.ZZB5','ZZB5 cash','GBP');`);

  // ---- A. the database amendment
  {
    const cases: Array<[string, string]> = [
      ['X : TID-123', 'TID-123'], ['X : TID-1234', 'TID-123'], ['TID-123-9', 'TID-123'], ['ATID-123', 'TID-123'], ['TID-123', 'TID-123'],
      ['a | T212 ID 1111-2222 | b', 'T212 ID 1111-2222'], ['T212 ID 1111-22223', 'T212 ID 1111-2222'], ['t212 id abc', 'T212 ID abc'],
      ['eToro | ID:5', 'ID:5'], ['TID:5', 'ID:5'], ['ID:55', 'ID:5'], ['AAA |  | EOF123', 'EOF123'], ['EOF1234', 'EOF123'], ['', 'TID-1'],
    ];
    const q = cases.map(([n, t], i) => `select ${i}, ($$${n}$$ ~ ('(^|[^A-Za-z0-9])' || $$${t}$$ || '($|[^A-Za-z0-9-])'))::text;`).join('\n');
    const db = sql(q).split('\n').map((l) => l.split('|')[1] === 'true');
    const ts = cases.map(([n, t]) => notesContainToken(n, t));
    check('A1 the database token rule gives the same answer as the import code in every case', JSON.stringify(db) === JSON.stringify(ts), `db=${db} ts=${ts}`);

    const row = `{"portfolio_id":"${P1}","asset_id":"${CASH}","type":"DEP","date":"2026-03-09","quantity":1,"price":5,"fee":0,"cash_value":5,"cash_ccy":"GBP","created_at":"2026-12-16T12:00:00.000Z","notes":"A-check : TID-1"}`;
    const bad = await session('b5-a2', `select count(*) from public.ingest_commit('${U}', '[${row}]'::jsonb, '[]'::jsonb, null, null, '[{"portfolio_id":"${P1}","type":"DEP","token":"TID-.*","count":0}]'::jsonb);`);
    const badCount = await session('b5-a2b', `select count(*) from public.ingest_commit('${U}', '[${row}]'::jsonb, '[]'::jsonb, null, null, '[{"portfolio_id":"${P1}","type":"DEP","token":"TID-1","count":-1}]'::jsonb);`);
    const notArray = await session('b5-a2c', `select count(*) from public.ingest_commit('${U}', '[${row}]'::jsonb, '[]'::jsonb, null, null, '{}'::jsonb);`);
    check('A2 a malformed token, count or list is refused; nothing written',
      bad.includes('invalid broker ID expectation') && badCount.includes('invalid broker ID expectation') && notArray.includes('must be a JSON array') && count(P1) === 0, bad + badCount + notArray);

    const foreign = await session('b5-a3', `select count(*) from public.ingest_commit('${U}', '[${row}]'::jsonb, '[]'::jsonb, null, null, '[{"portfolio_id":"${PO}","type":"DEP","token":"TID-1","count":0}]'::jsonb);`);
    const foreignOnly = await session('b5-a3b', `select count(*) from public.ingest_commit('${U}', '[]'::jsonb, '[]'::jsonb, null, null, '[{"portfolio_id":"${PO}","type":"DEP","token":"TID-1","count":0}]'::jsonb);`);
    check('A3 a broker-ID check on another owner\'s portfolio is refused, even with no rows; nothing written',
      foreign.includes('do not belong to this user') && foreignOnly.includes('do not belong to this user') && count(P1) === 0 && count(PO) === 0, foreign + foreignOnly);

    sql(`insert into public.transactions (portfolio_id, asset_id, type, date, quantity, price, fee, cash_value, cash_ccy, notes)
         values ('${P1}','${CASH}','DEP','2026-03-01',1,9,0,9,'GBP','earlier : TID-1')`);
    const stale = await session('b5-a4', `select count(*) from public.ingest_commit('${U}', '[${row}]'::jsonb, '[]'::jsonb, null, null, '[{"portfolio_id":"${P1}","type":"DEP","token":"TID-1","count":0}]'::jsonb);`);
    check('A4 a changed broker-ID count is refused under the lock (stale_plan); nothing written',
      stale.includes('stale_plan (broker ID check changed for 1 expectation(s))') && count(P1) === 1, stale);
    const exact = await session('b5-a4b', `select count(*) from public.ingest_commit('${U}', '[${row}]'::jsonb, '[]'::jsonb, null, null, '[{"portfolio_id":"${P1}","type":"DEP","token":"TID-1","count":1},{"portfolio_id":"${P1}","type":"WIT","token":"TID-1","count":0}]'::jsonb);`);
    check('A4 matching counts (per portfolio and type) commit', exact.trim() === '1' && count(P1) === 2, exact);
    const legacy = await session('b5-a5', `select count(*) from public.ingest_commit('${U}', '[${row.replace('2026-12-16T12:00:00.000Z', '2026-12-16T12:00:00.001Z')}]'::jsonb);`);
    check('A5 without the new parameter the function behaves as before (positional call)', legacy.trim() === '1' && count(P1) === 3, legacy);
    wipe(P1);

    const sig = sql(`select string_agg(pg_get_function_identity_arguments(oid), ' / ') from pg_proc where proname = 'ingest_commit' and pronamespace = 'public'::regnamespace`);
    const priv = sql(`select has_function_privilege('anon', 'public.ingest_commit(uuid,jsonb,jsonb,jsonb,uuid,jsonb,jsonb)', 'execute')::text || has_function_privilege('authenticated', 'public.ingest_commit(uuid,jsonb,jsonb,jsonb,uuid,jsonb,jsonb)', 'execute')::text || has_function_privilege('service_role', 'public.ingest_commit(uuid,jsonb,jsonb,jsonb,uuid,jsonb,jsonb)', 'execute')::text`);
    {
      // Through the API: a deliberate stale refusal must come back at once, as HH409.
      sql(`insert into public.transactions (portfolio_id, asset_id, type, date, quantity, price, fee, cash_value, cash_ccy, notes)
           values ('${P1}','${CASH}','DEP','2026-03-01',1,9,0,9,'GBP','earlier : TID-1')`);
      const t0 = Date.now();
      const { error } = await sb.rpc('ingest_commit', { p_user_id: U, p_rows: [JSON.parse(row)],
        p_expected_id_matches: [{ portfolio_id: P1, type: 'DEP', token: 'TID-1', count: 0 }] });
      const ms = Date.now() - t0;
      check('A7 through the API a stale-plan refusal returns promptly as HH409 (no automatic retry); nothing written',
        error?.code === 'HH409' && /stale_plan/.test(error?.message ?? '') && ms < 2000 && count(P1) === 1, `${ms}ms ${JSON.stringify(error)}`);
      wipe(P1);
    }
    // Step 5 (migration 20261222090000): the 7th parameter is the automation guard (required for, and only for, automated runs).
    check('A6 exactly one ingest_commit (the 7-parameter one); executable by the service role only',
      sig === 'p_user_id uuid, p_rows jsonb, p_adoptions jsonb, p_expected_identical jsonb, p_run_id uuid, p_expected_id_matches jsonb, p_automation jsonb' && priv === 'falsefalsetrue', `${sig} ${priv}`);
  }

  // ---- B. the CSV import through ingest_commit
  const csv1 = csvOf(ROWS('ZZB5 CSV ONE'));
  {
    const p = await previewCsv(csv1);
    const pb = p.body as any;
    check('B1 preview of a clean file: no warnings, the twins reported as information, a fingerprint',
      p.status === 200 && pb.warnings.length === 0 && JSON.stringify(pb.warningInfo) === JSON.stringify([{ kind: 'identical_in_file', rows: [5, 6] }]) && /^[0-9a-f]{64}$/.test(pb.warningFingerprint), JSON.stringify(pb).slice(0, 300));
    let passed: any[] = [];
    const capture = withRpc(async (a, real) => { passed = a.p_rows; return real(a); });
    const c = await confirmCsv(csv1, pb.warningFingerprint, { supabase: capture });
    check('B1 confirm imports every row, twins included', c.status === 200 && count(P1) === 5, JSON.stringify(c.body).slice(0, 300));

    // Storage equivalence: the same prepared rows written by the former direct insert (into P2).
    const { error } = await sb.from('transactions').insert(passed.map((r) => ({ ...r, portfolio_id: P2 })));
    const a = sql(`select ${STORED_COLS} from public.transactions where portfolio_id = '${P1}' order by created_at, id`);
    const b = sql(`select ${STORED_COLS} from public.transactions where portfolio_id = '${P2}' order by created_at, id`);
    const ca = sql(`select string_agg(to_char(created_at, 'YYYY-MM-DD HH24:MI:SS.MS'), ',' order by created_at) from public.transactions where portfolio_id = '${P1}'`);
    const cb = sql(`select string_agg(to_char(created_at, 'YYYY-MM-DD HH24:MI:SS.MS'), ',' order by created_at) from public.transactions where portfolio_id = '${P2}'`);
    check('B1 stored values identical to the former direct insert of the same rows (every column, order and created_at)', !error && a === b && ca === cb && a.length > 0, error?.message ?? '');
    wipe(P2);
  }
  {
    const p = await previewCsv(csv1);
    const ws = (p.body as any).warnings as any[];
    const kinds = ws.map((w) => `${w.row}:${w.kind}`).join(' ');
    check('B2 re-preview of the imported file: identical and broker-ID warnings for every row with existing matches',
      kinds === '2:broker_id 2:identical 3:broker_id 3:identical 4:broker_id 4:identical 5:identical 6:identical', kinds);
    const noAck = await confirmCsv(csv1, (p.body as any).warningFingerprint);
    check('B2 confirm without acknowledgement is refused; nothing written', noAck.status === 400 && (noAck.body as any).code === 'warnings_not_acknowledged' && count(P1) === 5);
    const ack = await confirmCsv(csv1, (p.body as any).warningFingerprint, { ack: true });
    check('B2 acknowledged duplicates are permitted through the CSV fallback', ack.status === 200 && count(P1) === 10, JSON.stringify(ack.body).slice(0, 200));
    wipe(P1);
  }
  {
    const p = await previewCsv(csv1);
    sql(`insert into public.transactions (portfolio_id, asset_id, type, date, quantity, price, fee, cash_value, cash_ccy, notes)
         values ('${P1}','${CASH}','INT','2026-03-04',1,0.37,0,0.37,'GBP','recorded after the preview')`);
    const c = await confirmCsv(csv1, (p.body as any).warningFingerprint, { ack: true });
    check('B3 a preview made stale by a later identical row is refused at confirm (preview had no warnings); nothing written',
      c.status === 409 && (c.body as any).code === 'stale_preview' && count(P1) === 1, JSON.stringify(c.body).slice(0, 200));
    wipe(P1);
  }
  {
    // Another write lands after the confirm's own re-check, just before ingest_commit takes the lock.
    const p = await previewCsv(csv1);
    const gapIdentical = withRpc(async (a, real) => {
      sql(`insert into public.transactions (portfolio_id, asset_id, type, date, quantity, price, fee, cash_value, cash_ccy, notes)
           values ('${P1}','${SEC}','BUY','2026-03-02',10,1.5,1,16,'GBP','gap row, notes differ')`);
      return real(a);
    });
    const c = await confirmCsv(csv1, (p.body as any).warningFingerprint, { supabase: gapIdentical });
    check('B4 an identical row written in the gap is refused under the lock; no transactions inserted by the import',
      c.status === 409 && /^No transactions were imported/.test((c.body as any).message) && count(P1) === 1, JSON.stringify(c.body).slice(0, 200));
    wipe(P1);

    const gapSameId = (strip: boolean) => withRpc(async (a, real) => {
      sql(`insert into public.transactions (portfolio_id, asset_id, type, date, quantity, price, fee, cash_value, cash_ccy, notes)
           values ('${P1}','${SEC}','BUY','2026-03-02',11,1.5,1,17.5,'GBP','amended report : TID-9001')`);
      return real(strip ? { ...a, p_expected_id_matches: null } : a);
    });
    const c2 = await confirmCsv(csv1, (p.body as any).warningFingerprint, { supabase: gapSameId(false) });
    check('B5 a same-broker-ID row with different values written in the gap is refused under the lock (the amendment); nothing inserted',
      c2.status === 409 && count(P1) === 1, JSON.stringify(c2.body).slice(0, 200));
    wipe(P1);
    const c3 = await confirmCsv(csv1, (p.body as any).warningFingerprint, { supabase: gapSameId(true) });
    check('B5 control: without the broker-ID re-check that gap row would have been missed (import went ahead)',
      c3.status === 200 && count(P1) === 6, JSON.stringify(c3.body).slice(0, 200));
    wipe(P1);
  }
  {
    const p = await previewCsv(csv1);
    const fp = (p.body as any).warningFingerprint;
    const [r1, r2] = await Promise.all([confirmCsv(csv1, fp), confirmCsv(csv1, fp)]);
    const statuses = [r1.status, r2.status].sort().join(',');
    check('B6 two confirms of the same preview racing: one imports, the other is refused; no duplicates',
      statuses === '200,409' && count(P1) === 5, `${statuses} rows=${count(P1)}`);
    wipe(P1);
  }
  {
    // The owner's insert lock, held by another transaction for 2 s.
    const p = await previewCsv(csv1);
    const holder = session('b5-b7-lock', `begin; select pg_advisory_xact_lock(hashtextextended('holdingshub.owner.${U}', 0)); select pg_sleep(3); commit;`);
    await untilLockHeld('b5-b7-lock');
    const t0 = Date.now();
    const c = await confirmCsv(csv1, (p.body as any).warningFingerprint);
    const waited = Date.now() - t0;
    await holder;
    check('B7 a CSV confirm waits for another write in progress for the same owner, then imports', c.status === 200 && waited >= 1500 && count(P1) === 5, `waited=${waited}ms`);
    wipe(P1);

    const p2 = await previewCsv(csv1);
    const holder2 = session('b5-b7-lock2', `begin; select pg_advisory_xact_lock(hashtextextended('holdingshub.owner.${U2}', 0)); select pg_sleep(3); commit;`);
    await untilLockHeld('b5-b7-lock2');
    const t1 = Date.now();
    const c2 = await confirmCsv(csv1, (p2.body as any).warningFingerprint);
    const waited2 = Date.now() - t1;
    await holder2;
    check('B7 a different owner\'s write in progress does not delay it', c2.status === 200 && waited2 < 1000, `waited=${waited2}ms`);
    wipe(P1);
  }
  {
    const rows = [
      { portfolio: 'ZZB5 CSV ONE', ticker: 'ZZB5SEC', transaction_type: 'BUY', date_time: '2026-03-02', quantity: 10, price: 1.5, fee: 0, cash_value: 15, notes: '' },
      { portfolio: 'ZZB5 CSV ONE', ticker: 'ZZB5SEC', transaction_type: 'TOT', date_time: '2026-03-05', quantity: 4, price: 1.5, fee: 0, cash_value: '', notes: '' },
      { portfolio: 'ZZB5 CSV ONE', ticker: 'ZZB5SEC', transaction_type: 'TIN', date_time: '2026-03-06', quantity: 2, price: 1.5, fee: 0, cash_value: '', notes: '' },
      { portfolio: 'ZZB5 CSV ONE', ticker: 'CASH.ZZB5', transaction_type: 'TIN', date_time: '2026-03-06', quantity: 1, price: 5, fee: 0, cash_value: 5, notes: '' },
    ];
    const csv = csvOf(rows);
    const p = await previewCsv(csv);
    const c = await confirmCsv(csv, (p.body as any).warningFingerprint);
    const tr = sql(`select string_agg(t.type || ':' || tr.status, ',' order by t.type) from public.transfers tr join public.transactions t
      on t.id in (tr.in_transaction_id, tr.out_transaction_id) where t.portfolio_id = '${P1}'`);
    check('B8 security TIN/TOT rows get their pending transfer records exactly once; the cash transfer none',
      c.status === 200 && tr === 'TIN:pending_in,TOT:pending_out' && ((c.body as any).transferResult?.errors ?? []).length === 0, `${tr} ${JSON.stringify((c.body as any).transferResult)}`);
    wipe(P1);
  }
  {
    // 1001 rows: the API returns at most 1000 from ingest_commit; the last row is a security TIN.
    const rows: Array<Record<string, string | number>> = Array.from({ length: 1000 }, (_, i) => ({
      portfolio: 'ZZB5 CSV ONE', ticker: 'CASH.ZZB5', transaction_type: 'DEP', date_time: '2026-03-02', quantity: 1, price: i + 1, fee: 0, cash_value: i + 1, notes: '' }));
    rows.push({ portfolio: 'ZZB5 CSV ONE', ticker: 'ZZB5SEC', transaction_type: 'TIN', date_time: '2026-03-03', quantity: 3, price: 2, fee: 0, cash_value: '', notes: '' });
    const csv = csvOf(rows);
    const p = await previewCsv(csv);
    const c = await confirmCsv(csv, (p.body as any).warningFingerprint);
    const tin = sql(`select count(*) from public.transfers tr join public.transactions t on t.id = tr.in_transaction_id where t.portfolio_id = '${P1}' and t.type = 'TIN'`);
    check('B9 a 1001-row import stores every row and records the transfer of its last row (read back past the 1000-row reply limit)',
      c.status === 200 && count(P1) === 1001 && tin === '1' && ((c.body as any).transferResult?.errors ?? []).length === 0, `rows=${count(P1)} tin=${tin} ${JSON.stringify((c.body as any).transferResult).slice(0, 200)}`);
    wipe(P1);
  }

  // ---- E. end to end through the real local API (signed-in synthetic user)
  {
    let reachable = true;
    try { await fetch(APP_ORIGIN); } catch { reachable = false; }
    if (!reachable) {
      check(`E the local Next.js server is reachable at ${APP_ORIGIN}`, false, 'start it to run the end-to-end checks');
    } else {
      const { data: created, error: cErr } = await sb.auth.admin.createUser({ email: E2E_EMAIL, email_confirm: true });
      if (cErr || !created.user) throw cErr ?? new Error('could not create the e2e user');
      const EU = created.user.id;
      sql(`insert into public.portfolios (id, name, base_currency, user_id) values ('${PE}','ZZB5 E2E','GBP','${EU}')`);
      const cookie = await live.buildAuthenticatedCookieHeader(E2E_EMAIL);
      const post = async (stage: string, csv: string, extra: Record<string, string> = {}) => {
        const fd = new FormData();
        fd.append('file', new File([csv], 'import.csv', { type: 'text/csv' }));
        for (const [k, v] of Object.entries(extra)) fd.append(k, v);
        const res = await fetch(`${APP_ORIGIN}/api/import-transactions?stage=${stage}`, { method: 'POST', body: fd, headers: { cookie } });
        return { status: res.status, body: await res.json() as any };
      };
      const csv = csvOf(ROWS('ZZB5 E2E'));
      const p = await post('preview', csv);
      const c = await post('confirm', csv, { confirmedTickers: '[]', warningFingerprint: p.body.warningFingerprint });
      const viaApi = sql(`select ${STORED_COLS} from public.transactions where portfolio_id = '${PE}' order by created_at, id`);
      // The same file through the library (as B1) for the reference owner, compared column for column.
      const ref = await previewCsv(csv1);
      await confirmCsv(csv1, (ref.body as any).warningFingerprint);
      const viaLib = sql(`select ${STORED_COLS} from public.transactions where portfolio_id = '${P1}' order by created_at, id`);
      check('E1 preview and confirm through the real API import the file; stored rows identical to the library path',
        p.status === 200 && c.status === 200 && count(PE) === 5 && viaApi === viaLib, `${p.status} ${c.status} ${JSON.stringify(c.body).slice(0, 200)}`);
      const again = await post('confirm', csv, { confirmedTickers: '[]', warningFingerprint: p.body.warningFingerprint });
      check('E2 the same confirm repeated through the API is refused as stale; nothing more written', again.status === 409 && count(PE) === 5, JSON.stringify(again.body).slice(0, 200));
      const otherUser = await post('preview', csvOf(ROWS('ZZB5 CSV ONE')));
      check('E3 through the API, another user\'s portfolio is not matched (rows rejected, not warned)',
        otherUser.status === 200 && otherUser.body.validCount === 0 && otherUser.body.warnings.length === 0, JSON.stringify(otherUser.body).slice(0, 200));
      wipe(P1); wipe(PE);

      // F. A CSV confirm through the real API refused under the owner lock.
      // Another transaction holds the owner's lock and inserts an identical
      // row (invisible until it commits), so the confirm's own re-check passes
      // and ingest_commit then waits for the lock and finds the row.
      {
        const f = await post('preview', csv);
        const holder = session('b5-f-lock', `begin; select pg_advisory_xact_lock(hashtextextended('holdingshub.owner.${EU}', 0));
          insert into public.transactions (portfolio_id, asset_id, type, date, quantity, price, fee, cash_value, cash_ccy, notes)
          values ('${PE}','${SEC}','BUY','2026-03-02',10,1.5,1,16,'GBP','F gap row');
          select pg_sleep(3); commit;`);
        await untilLockHeld('b5-f-lock');
        const confirmP = post('confirm', csv, { confirmedTickers: '[]', warningFingerprint: f.body.warningFingerprint });
        await holder;
        const released = Date.now();
        const r = await confirmP;
        const afterRelease = Date.now() - released;
        check('F1 through the API a refusal under the lock is prompt: answered within 1.5 s of the lock being released (no retries)',
          afterRelease < 1500, `${afterRelease}ms`);
        check('F2 the user gets the intended preview-again response (409 stale_preview, "No transactions were imported")',
          r.status === 409 && r.body.code === 'stale_preview' && /^No transactions were imported/.test(r.body.message) && /Select Preview Import again/.test(r.body.message), JSON.stringify(r.body).slice(0, 300));
        check('F3 no transactions written by the refused import (only the other transaction\'s row exists)', count(PE) === 1, `rows=${count(PE)}`);
        // Undo the cause; the rejected request must not succeed later.
        sql(`delete from public.transactions where portfolio_id = '${PE}' and notes = 'F gap row'`);
        await sleep(5000);
        const active = sql(`select count(*) from pg_stat_activity where query ilike '%ingest_commit%' and state = 'active' and pid <> pg_backend_pid() and backend_type = 'client backend' and application_name not like 'b5-%'`);
        check('F4 after the cause is undone, the rejected request never succeeds (no rows 5 s later, no commit still running)',
          count(PE) === 0 && active === '0', `rows=${count(PE)} active=${active}`);
      }
      wipe(PE);
    }
  }

  // ---- G. the native path (confirmIngest, through the API) refused under the lock
  {
    sql(`update public.portfolios set ingest_baseline = '2026-02-28' where id = '${P1}'`);
    const COVER = { from: '2026-03-01', to: '2026-03-31', completeThrough: '2026-03-31' };
    const rows: any[] = [
      { portfolio_id: P1, asset_id: CASH, type: 'DIV', date: '2026-03-10', quantity: 0, price: 0, fee: 0, cash_value: 10, cash_ccy: 'GBP',
        settle_value: 0, settle_ccy: 'GBP', cash_fx_to_portfolio: null, split_factor: null, keyKind: 'id', key: 'G1', brokerTime: '2026-03-10T10:00:00Z', notes: 'b5 G' },
    ];
    const ctx = await loadPlanContext(sb, U, [P1]);
    const plan = planIngest({ broker: 'IBKR', coverage: COVER, rows, portfolios: ctx.portfolios, keysInOtherPortfolios: ctx.keysInOtherPortfolios });
    const runId = '00000000-0000-0000-0000-00000b5c0e01';
    const holder = session('b5-g-lock', `begin; select pg_advisory_xact_lock(hashtextextended('holdingshub.owner.${U}', 0));
      insert into public.transactions (portfolio_id, asset_id, type, date, quantity, price, fee, cash_value, cash_ccy, notes, source_key)
      values ('${P1}','${CASH}','DIV','2026-03-10',0,0,0,10,'GBP','G gap row','id:IBKR:G1');
      select pg_sleep(3); commit;`);
    await untilLockHeld('b5-g-lock');
    const outP = confirmIngest({ supabase: sb, userId: U, runId, approvedFingerprint: plan.fingerprint, origin: 'manual', broker: 'IBKR',
      coverage: COVER, coverageSource: 'user_stated', portfolioIds: [P1], rows, report: { sha256: 'd'.repeat(64), filename: 'synthetic.csv' } });
    await holder;
    const released = Date.now();
    const out = await outP;
    const afterRelease = Date.now() - released;
    const run = sql(`select status || '|' || coalesce(error_code, '') from public.import_runs where id = '${runId}'`);
    check('G1 native: a refusal under the lock is prompt (within 1.5 s of the lock being released)', afterRelease < 1500, `${afterRelease}ms`);
    check('G2 native: the run is recorded failed with the stale-plan code HH409; only the other transaction\'s row exists',
      out.status === 'failed' && out.code === 'HH409' && /stale_plan/.test(out.message ?? '') && run === 'failed|HH409' && count(P1) === 1,
      `${JSON.stringify(out)} run=${run} rows=${count(P1)}`);
    sql(`delete from public.transactions where portfolio_id = '${P1}' and notes = 'G gap row'`);
    await sleep(5000);
    check('G3 native: after the cause is undone, the refused run never commits (no rows, run still failed)',
      count(P1) === 0 && sql(`select status from public.import_runs where id = '${runId}'`) === 'failed', `rows=${count(P1)}`);
    const again = await confirmIngest({ supabase: sb, userId: U, runId, approvedFingerprint: plan.fingerprint, origin: 'manual', broker: 'IBKR',
      coverage: COVER, coverageSource: 'user_stated', portfolioIds: [P1], rows, report: { sha256: 'd'.repeat(64), filename: 'synthetic.csv' } });
    check('G4 native: repeating the same run id returns the stored failure and writes nothing', again.status === 'failed' && count(P1) === 0, JSON.stringify(again));
    wipe(P1);
  }
}

main()
  .catch((err) => { failed += 1; console.log(`FAILED: unexpected error — ${String(err?.stack ?? err)}`); })
  .finally(() => {
    try { cleanup(); } catch (err) { failed += 1; console.log(`FAILED: cleanup — ${String(err)}`); }
    const left = sql(`select (select count(*) from auth.users where id in ('${U}','${U2}') or email = '${E2E_EMAIL}') + (select count(*) from public.portfolios where id in (${PIDS}))
      + (select count(*) from public.transactions where portfolio_id in (${PIDS})) + (select count(*) from public.assets where id in ('${SEC}','${CASH}'))`);
    check('nothing left behind (users, portfolios, assets, transactions, transfers)', left === '0', `left=${left}`);
    console.log(failed === 0 ? 'BROKER INGESTION CSV CHECKS PASSED' : 'BROKER INGESTION CSV CHECKS FAILED');
    process.exit(failed === 0 ? 0 : 1);
  });
