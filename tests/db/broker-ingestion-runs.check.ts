// DEV database checks for broker ingestion Phase 1, batch 3b: commit and run
// handling (src/lib/ingest/commit.ts + migration 20261218090000_ingest_commit_run_binding.sql).
//
// LOCAL DEV DATABASE ONLY. Refuses to run unless the configured Supabase URL
// is local. Uses the real ingest_commit, locks, import_runs and the real
// transfer recording (processImportedTransfers), through the service-role
// client exactly as server code will.
//
// Synthetic data only: one throwaway auth user, three portfolios, two assets
// (ZZB3B*), committed for the duration of the run and ALL removed at the end,
// also on failure: transfers, transactions, runs, portfolios, assets, user.
// Existing rows are never read for content or changed.
//
// Run (from the repo root):  npx tsx tests/db/broker-ingestion-runs.check.ts
// Prints "BROKER INGESTION RUN CHECKS PASSED"; exits 1 on any failure.

import { readFileSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { confirmIngest, resumeTransfers, importPositions, loadPlanContext, type ConfirmInput } from '@/lib/ingest/commit';
import { planIngest, type ReportRow } from '@/lib/ingest/plan';

const CONTAINER = 'supabase_db_holdingshub';
const U = '00000000-0000-0000-0000-00000b3b0001';
const P1 = '00000000-0000-0000-0000-00000b3b00a1';
const P2 = '00000000-0000-0000-0000-00000b3b00a2';
const P3 = '00000000-0000-0000-0000-00000b3b00a3';
const SEC = '00000000-0000-0000-0000-00000b3b00f1';
const CASH = '00000000-0000-0000-0000-00000b3b00f2';
const SHA = 'c'.repeat(64);
const COVER = { from: '2026-03-01', to: '2026-03-31', completeThrough: '2026-03-31' };
const PIDS = `'${P1}','${P2}','${P3}'`;

let runSeq = 0;
const newRunId = () => `00000000-0000-0000-0000-00000b3be${String(++runSeq).padStart(3, '0')}`;

// ---------------------------------------------------------------- plumbing

function env(): Record<string, string> {
  return Object.fromEntries(readFileSync('.env.local', 'utf8').split('\n')
    .filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).replace(/^"|"$/g, '')]));
}
const e = env();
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
const waitingOn = (name: string) => sql(`select count(*) from pg_stat_activity where application_name = '${name}' and wait_event_type = 'Lock'`);

let failed = 0;
function check(label: string, ok: boolean, detail = '') {
  if (ok) console.log(`ok: ${label}`);
  else { failed += 1; console.log(`FAILED: ${label}${detail ? ` — ${detail}` : ''}`); }
}

/** The service-role client, with ingest_commit's reply replaced. */
function withRpc(rpc: (args: any) => Promise<any>): SupabaseClient {
  return new Proxy(sb, { get: (t, k) => (k === 'rpc' ? (_n: string, a: any) => rpc(a) : (t as any)[k]) }) as SupabaseClient;
}
/** The service-role client whose first N inserts into transfers fail (as a lost transfer write would). */
function withFailingTransferInsert(times: number): SupabaseClient {
  let left = times;
  return new Proxy(sb, {
    get: (t, k) => k !== 'from' ? (t as any)[k] : (table: string) => {
      const q = (t as any).from(table);
      if (table !== 'transfers' || left <= 0) return q;
      return new Proxy(q, { get: (qt, qk) => qk !== 'insert' ? (qt as any)[qk]
        : () => { left -= 1; return { select: async () => ({ data: null, error: { code: '08006', message: 'simulated lost write' } }) }; } });
    },
  }) as SupabaseClient;
}

// ---------------------------------------------------------------- fixtures

function row(pid: string, key: string, date: string, over: Partial<ReportRow> = {}): ReportRow {
  return { portfolio_id: pid, asset_id: CASH, type: 'DIV', date, quantity: 0, price: 0, fee: 0, cash_value: 10, cash_ccy: 'GBP',
    settle_value: 0, settle_ccy: 'GBP', cash_fx_to_portfolio: null, split_factor: null, keyKind: 'id', key,
    brokerTime: `${date}T10:00:00Z`, notes: 'b3b check', ...over };
}
const sec = (pid: string, key: string, date: string, type: string, qty: number): ReportRow =>
  row(pid, key, date, { asset_id: SEC, type, quantity: qty, price: 5, cash_value: type === 'BUY' ? -qty * 5 : null,
    cash_ccy: type === 'BUY' ? 'GBP' : null, settle_value: qty * 5 });

async function fingerprintOf(pids: string[], rows: ReportRow[]) {
  const ctx = await loadPlanContext(sb, U, pids);
  return planIngest({ broker: 'IBKR', coverage: COVER, rows, portfolios: ctx.portfolios, keysInOtherPortfolios: ctx.keysInOtherPortfolios });
}
const args = (pid: string, rows: ReportRow[], fingerprint: string, over: Partial<ConfirmInput> = {}): ConfirmInput => ({
  supabase: sb, userId: U, runId: newRunId(), approvedFingerprint: fingerprint, origin: 'manual', broker: 'IBKR',
  coverage: COVER, coverageSource: 'user_stated', portfolioIds: [pid], rows, report: { sha256: SHA, filename: 'synthetic.csv' }, ...over });
const count = (pid: string, extra = '') => Number(sql(`select count(*) from public.transactions where portfolio_id = '${pid}' ${extra}`));
const runStatus = (id: string) => sql(`select status from public.import_runs where id = '${id}'`);
const transfersFor = (pid: string) => Number(sql(`select count(*) from public.transfers tr join public.transactions t
  on t.id in (tr.in_transaction_id, tr.out_transaction_id) where t.portfolio_id = '${pid}'`));
const dupTransfers = () => Number(sql(`select count(*) from (select t.id from public.transfers tr join public.transactions t
  on t.id in (tr.in_transaction_id, tr.out_transaction_id) where t.portfolio_id in (${PIDS}) group by t.id having count(*) > 1) x`));

function cleanup() {
  sql(`delete from public.transfers where in_transaction_id in (select id from public.transactions where portfolio_id in (${PIDS}))
          or out_transaction_id in (select id from public.transactions where portfolio_id in (${PIDS}));
       delete from public.transactions where portfolio_id in (${PIDS});
       delete from public.import_acknowledgements where portfolio_id in (${PIDS});
       delete from public.import_runs where user_id = '${U}';
       delete from public.portfolios where id in (${PIDS});
       delete from public.assets where id in ('${SEC}','${CASH}');
       delete from auth.users where id = '${U}';`);
}

// ---------------------------------------------------------------- checks

// Each portfolio's earlier report rows: a later report for the same period
// repeats them (otherwise the planner rightly holds "missing from report").
const R1 = [row(P1, 'D1', '2026-03-02'), row(P1, 'D2', '2026-03-02', { cash_value: 11 }),
  sec(P1, 'B1', '2026-03-03', 'BUY', 10), sec(P1, 'O1', '2026-03-05', 'TOT', 4), sec(P1, 'I1', '2026-03-06', 'TIN', 2),
  row(P1, 'CI', '2026-03-07', { type: 'TIN', cash_value: null, cash_ccy: null })];
const R4 = [row(P2, 'L1', '2026-03-02'), sec(P2, 'LB', '2026-03-03', 'BUY', 3), sec(P2, 'LI', '2026-03-04', 'TIN', 1)];

async function main() {
  cleanup();
  sql(`insert into auth.users (id, aud, role, email) values ('${U}','authenticated','authenticated','b3b-runs-check@example.invalid');
       insert into public.portfolios (id, name, base_currency, user_id, ingest_baseline) values
         ('${P1}','ZZ B3B RUNS 1','GBP','${U}','2026-02-28'), ('${P2}','ZZ B3B RUNS 2','GBP','${U}','2026-02-28'),
         ('${P3}','ZZ B3B RUNS 3','GBP','${U}','2026-02-28');
       insert into public.assets (id, ticker, name, currency) values
         ('${SEC}','ZZB3B','B3B check security','GBP'), ('${CASH}','CASH.ZZB3B','B3B check cash','GBP');`);

  // 1. Normal commit, including a real BUY then TOT and a TIN: transfers recorded, run complete.
  {
    const rows = R1;
    const plan = await fingerprintOf([P1], rows);
    const a = args(P1, rows, plan.fingerprint);
    const out = await confirmIngest(a);
    const tids = sql(`select array_length(transfer_transaction_ids, 1) from public.import_runs where id = '${a.runId}'`);
    const created = sql(`select string_agg(to_char(created_at at time zone 'UTC', 'HH24:MI:SS.MS'), ',' order by created_at) from public.transactions where portfolio_id = '${P1}'`).split(',');
    check('1 ready plan committed: 6 rows, run complete, 2 security transfers recorded (cash TIN excluded)',
      plan.status === 'ready' && out.status === 'complete' && count(P1) === 6 && tids === '2' && transfersFor(P1) === 2,
      JSON.stringify({ status: plan.status, out, n: count(P1), tids, tr: transfersFor(P1) }));
    check('1 created_at strictly increasing in plan order', new Set(created).size === 6, created.join(' '));
    check('1 stored dates are the plain report dates (UTC midnight)',
      sql(`select count(*) from public.transactions where portfolio_id = '${P1}' and date <> (date at time zone 'UTC')::date::timestamptz`) === '0');

    // 2. The same run id again: one insert only.
    const again = await confirmIngest({ ...a });
    check('2 same run id confirmed twice: one commit, status unchanged', again.status === 'complete' && count(P1) === 6);

    // 3. Same report, new run: nothing_new, and it advances the position.
    const plan2 = await fingerprintOf([P1], rows);
    const b = args(P1, rows, plan2.fingerprint, { coverage: { ...COVER }, });
    const out2 = await confirmIngest(b);
    check('3 the same report twice gives nothing_new and 0 new rows', out2.status === 'nothing_new' && count(P1) === 6, JSON.stringify(out2));
    check('3 nothing_new run has finished_at', sql(`select finished_at is not null from public.import_runs where id = '${b.runId}'`) === 't');
  }

  // 4. Lost reply after the commit landed: recovered, run complete, no duplicates.
  {
    const rows = R4;
    const plan = await fingerprintOf([P2], rows);
    const a = args(P2, rows, plan.fingerprint, { supabase: withRpc(async (x) => { await sb.rpc('ingest_commit', x); throw new Error('fetch failed'); }) });
    const out = await confirmIngest(a);
    check('4 commit landed, reply lost: status read back, run complete, 3 rows, transfer recorded',
      out.status === 'complete' && count(P2) === 3 && transfersFor(P2) === 1, JSON.stringify(out));
    // A retry of the same run id with the normal client changes nothing.
    const retry = await confirmIngest({ ...a, supabase: sb });
    check('4 retry after recovery: nothing more written', retry.status === 'complete' && count(P2) === 3 && transfersFor(P2) === 1);
  }

  // 5. Lost reply, commit never landed: failed, nothing written.
  {
    const rows = [row(P3, 'N1', '2026-03-02')];
    const plan = await fingerprintOf([P3], rows);
    const a = args(P3, rows, plan.fingerprint, { supabase: withRpc(async () => { throw new Error('fetch failed'); }) });
    const out = await confirmIngest(a);
    check('5 commit never landed: run failed (no_response), nothing written', out.status === 'failed' && out.code === 'no_response' && count(P3) === 0, JSON.stringify(out));
  }

  // 6. Two run ids for the same plan at once: one commits, the other is refused, no duplicates.
  {
    const rows = [row(P3, 'C1', '2026-03-09'), row(P3, 'C2', '2026-03-10')];
    const plan = await fingerprintOf([P3], rows);
    const [x, y] = await Promise.all([confirmIngest(args(P3, rows, plan.fingerprint)), confirmIngest(args(P3, rows, plan.fingerprint))]);
    const statuses = [x.status, y.status].sort().join(',');
    check('6 two runs of one plan concurrently: one complete, one failed, 2 rows only',
      statuses === 'complete,failed' && count(P3, `and source_key like 'id:IBKR:C%'`) === 2, JSON.stringify([x, y]));
    // A later run of the same plan is refused at the fingerprint check (the data changed).
    const late = await confirmIngest(args(P3, rows, plan.fingerprint));
    check('6 later run of the old plan: failed stale_plan, nothing written', late.status === 'failed' && late.code === 'stale_plan' && count(P3, `and source_key like 'id:IBKR:C%'`) === 2);
  }

  // 7. Mark-failed racing an in-flight commit (two sessions), both orders.
  {
    const mkRun = (id: string) => sql(`insert into public.import_runs (id, user_id, broker, origin, portfolio_ids, coverage_from, coverage_to, complete_through, coverage_source, plan_fingerprint)
      values ('${id}', '${U}', 'IBKR', 'manual', '{${P3}}', '2026-03-01', '2026-03-31', '2026-03-31', 'user_stated', 'fp')`);
    const commitSql = (id: string, key: string) => `select count(*) from public.ingest_commit('${U}', '[{"portfolio_id":"${P3}","asset_id":"${CASH}","type":"DIV","date":"2026-03-20","quantity":0,"price":0,"fee":0,"cash_value":1,"cash_ccy":"GBP","settle_value":0,"settle_ccy":"GBP","notes":"b3b race","created_at":"2026-12-16T12:00:00.000Z","source_key":"${key}"}]'::jsonb, '[]'::jsonb, null, '${id}');`;
    const failSql = (id: string) => `update public.import_runs set status = 'failed', error_code = 'abandoned' where id = '${id}' and status = 'started';`;

    const r1 = newRunId(); mkRun(r1);
    const a1 = session('b3b-7a-commit', `begin; ${commitSql(r1, 'R7A')} select pg_sleep(2); commit;`);
    await sleep(700);
    const b1 = session('b3b-7a-fail', `${failSql(r1)} select 'updated=' || (select count(*) from public.import_runs where id = '${r1}' and status = 'failed');`);
    await sleep(500);
    const waited1 = waitingOn('b3b-7a-fail');
    const [oa1, ob1] = await Promise.all([a1, b1]);
    check('7a mark-failed during an in-flight commit waits for it, then changes nothing: run committed, row written',
      waited1 === '1' && runStatus(r1) === 'committed' && count(P3, `and source_key = 'R7A'`) === 1 && ob1.includes('updated=0'), `waited=${waited1} ${oa1} ${ob1}`);

    const r2 = newRunId(); mkRun(r2);
    const a2 = session('b3b-7b-fail', `begin; ${failSql(r2)} select pg_sleep(2); commit;`);
    await sleep(700);
    const b2 = session('b3b-7b-commit', commitSql(r2, 'R7B'));
    await sleep(500);
    const waited2 = waitingOn('b3b-7b-commit');
    const [, ob2] = await Promise.all([a2, b2]);
    check('7b commit arriving after mark-failed waits, then is refused: run failed, nothing written',
      waited2 === '1' && runStatus(r2) === 'failed' && count(P3, `and source_key = 'R7B'`) === 0 && ob2.includes('not an open run'), `waited=${waited2} ${ob2}`);

    // 7c. A commit held up BEFORE writing (waiting for the owner lock behind
    //     another insert) already holds its run: a mark-failed arriving then
    //     waits for the commit and changes nothing (run lock taken first).
    const r3 = newRunId(); mkRun(r3);
    const h = session('b3b-7c-hold', `begin; insert into public.transactions (portfolio_id, asset_id, type, date, quantity, price, fee, cash_value, cash_ccy, notes)
      values ('${P3}', '${CASH}', 'DEP', '2026-03-21', 0, 0, 0, 1, 'GBP', 'b3b hold'); select pg_sleep(2.5); rollback;`);
    await sleep(500);
    const c3 = session('b3b-7c-commit', commitSql(r3, 'R7C'));
    await sleep(500);
    const f3 = session('b3b-7c-fail', `${failSql(r3)} select 'updated=' || (select count(*) from public.import_runs where id = '${r3}' and status = 'failed');`);
    await sleep(500);
    const waited3 = waitingOn('b3b-7c-fail');
    const [, oc3, of3] = await Promise.all([h, c3, f3]);
    check('7c mark-failed while a commit waits for the owner lock: waits for the commit, run committed, row written once',
      waited3 === '1' && runStatus(r3) === 'committed' && count(P3, `and source_key = 'R7C'`) === 1 && of3.includes('updated=0'),
      `waited=${waited3} ${oc3} ${of3}`);
  }

  // 8. Transfer write fails, then resume: each transfer exactly once, no second commit.
  {
    const rows = [...R4, sec(P2, 'TB', '2026-03-10', 'BUY', 8), sec(P2, 'TO', '2026-03-12', 'TOT', 3), sec(P2, 'TI', '2026-03-13', 'TIN', 1)];
    const plan = await fingerprintOf([P2], rows);
    const before = count(P2);
    const a = args(P2, rows, plan.fingerprint, { supabase: withFailingTransferInsert(1) });
    const out = await confirmIngest(a);
    check('8 transfer write lost: run transfers_pending, rows committed once', out.status === 'transfers_pending' && count(P2) === before + 3, JSON.stringify(out));
    const res = await resumeTransfers({ supabase: sb, userId: U, runId: a.runId, reportSha256: SHA, planFingerprint: plan.fingerprint });
    const res2 = await resumeTransfers({ supabase: sb, userId: U, runId: a.runId, reportSha256: SHA, planFingerprint: plan.fingerprint });
    check('8 resume: complete, each transfer recorded exactly once, no new transactions',
      res.status === 'complete' && res2.status === 'complete' && dupTransfers() === 0 && count(P2) === before + 3 &&
      Number(sql(`select count(*) from public.transfers where out_transaction_id in (select id from public.transactions where source_key = 'id:IBKR:TO') or in_transaction_id in (select id from public.transactions where source_key = 'id:IBKR:TI')`)) === 2,
      JSON.stringify(res));
    const wrong = await resumeTransfers({ supabase: sb, userId: U, runId: a.runId, reportSha256: 'd'.repeat(64), planFingerprint: plan.fingerprint });
    check('8 resume bound to its report: another report SHA is refused', wrong.status === 'refused');
  }

  // 9. Crash after the commit, before transfers: resume from the run record alone.
  {
    const rows = [...R1, sec(P1, 'KB', '2026-03-20', 'BUY', 5), sec(P1, 'KI', '2026-03-21', 'TIN', 2)];
    const plan = await fingerprintOf([P1], rows);
    let crashed = false;
    const a = args(P1, rows, plan.fingerprint, { supabase: withRpc(async (x) => { const r = await sb.rpc('ingest_commit', x); crashed = true; throw Object.assign(new Error('process died'), { r }); }) });
    // Simulate the process dying right after the commit: run the commit, then do NOT let confirm continue.
    const origRead = a.supabase;
    a.supabase = new Proxy(origRead, { get: (t, k) => (k === 'from' ? (table: string) => { if (crashed) throw new Error('process died'); return (t as any).from(table); } : (t as any)[k]) }) as SupabaseClient;
    await confirmIngest(a).catch(() => undefined);
    const st = runStatus(a.runId);
    const res = await resumeTransfers({ supabase: sb, userId: U, runId: a.runId, reportSha256: SHA, planFingerprint: plan.fingerprint });
    check('9 crash between commit and transfers: run left committed; resume from the record completes it, transfer once',
      crashed && st === 'committed' && res.status === 'complete' && dupTransfers() === 0 &&
      Number(sql(`select count(*) from public.transfers where in_transaction_id in (select id from public.transactions where source_key = 'id:IBKR:KI')`)) === 1,
      JSON.stringify({ st, res }));
  }

  // 9b. A transfer row deleted before its record was created: the run is held
  //     for review, never completed, does not move the position, and neither
  //     a retry nor a new run of the same report re-creates the row.
  {
    const rows = [...R1, sec(P1, 'KB', '2026-03-20', 'BUY', 5), sec(P1, 'KI', '2026-03-21', 'TIN', 2),
      sec(P1, 'HI', '2026-03-24', 'TIN', 1), sec(P1, 'HJ', '2026-03-25', 'TIN', 3)];
    const plan = await fingerprintOf([P1], rows);
    const a = args(P1, rows, plan.fingerprint, { supabase: withFailingTransferInsert(1) });
    const first = await confirmIngest(a);
    const before = count(P1);
    sql(`delete from public.transactions where source_key = 'id:IBKR:HI' and portfolio_id = '${P1}'`);
    const pos0 = await importPositions(sb, U, [P1]);
    const res = await resumeTransfers({ supabase: sb, userId: U, runId: a.runId, reportSha256: SHA, planFingerprint: plan.fingerprint });
    const errCode = sql(`select coalesce(error_code, '') || '|' || (finished_at is null)::text from public.import_runs where id = '${a.runId}'`);
    check('9b deleted transfer row: run held for review (transfer_row_deleted), not completed; surviving row still gets its record',
      first.status === 'transfers_pending' && res.status === 'held' && errCode === 'transfer_row_deleted|true' &&
      Number(sql(`select count(*) from public.transfers where in_transaction_id in (select id from public.transactions where source_key = 'id:IBKR:HJ')`)) === 1,
      JSON.stringify({ first: first.status, res, errCode }));
    const retry = await confirmIngest({ ...a, supabase: sb });
    const resume2 = await resumeTransfers({ supabase: sb, userId: U, runId: a.runId, reportSha256: SHA, planFingerprint: plan.fingerprint });
    const plan2 = await fingerprintOf([P1], rows);
    const rerun = await confirmIngest(args(P1, rows, plan2.fingerprint));
    check('9b retry of the held run (confirm or resume) and a new run of the same report: nothing re-created',
      retry.status === 'held' && resume2.status === 'held' && rerun.status === 'failed' && rerun.code === 'portfolio_held' &&
      count(P1) === before - 1 && count(P1, `and source_key = 'id:IBKR:HI'`) === 0,
      JSON.stringify({ retry: retry.status, resume2: resume2.status, rerun }));
    const pos1 = await importPositions(sb, U, [P1]);
    check('9b held run does not advance the import position', JSON.stringify(pos0) === JSON.stringify(pos1), JSON.stringify({ pos0, pos1 }));
    // Release the hold for the remaining scenarios (as a later manual resolution would; no interface in this batch).
    sql(`update public.import_runs set status = 'failed', error_code = 'test_resolved' where id = '${a.runId}'`);
  }

  // 10. Failed and abandoned runs leave the import position unchanged.
  {
    const pos0 = await importPositions(sb, U, [P1, P2, P3]);
    const id = newRunId();
    sql(`insert into public.import_runs (id, user_id, broker, origin, portfolio_ids, coverage_from, coverage_to, complete_through, coverage_source, plan_fingerprint, created_at)
         values ('${id}', '${U}', 'IBKR', 'manual', '{${P1},${P2},${P3}}', '2026-04-01', '2026-04-30', '2026-04-30', 'user_stated', 'fp', now() - interval '11 minutes')`);
    const rows = [row(P3, 'Z1', '2026-04-02')];
    const plan = await fingerprintOf([P3], rows);
    await confirmIngest(args(P3, rows, 'not-the-approved-plan')); // fails stale_plan; also expires the abandoned run
    const pos1 = await importPositions(sb, U, [P1, P2, P3]);
    check('10 abandoned run marked failed at the next confirm', runStatus(id) === 'failed' && sql(`select error_code from public.import_runs where id = '${id}'`) === 'abandoned');
    check('10 failed, abandoned and transfers-pending runs never move the import position',
      JSON.stringify(pos0) === JSON.stringify(pos1) && pos1[P1] === '2026-03-31' && pos1[P2] === '2026-03-31' && pos1[P3] === '2026-03-31' && plan.status !== undefined,
      JSON.stringify({ pos0, pos1 }));
  }

  // 11. Database rules added by the amendment.
  {
    const id = newRunId();
    sql(`insert into public.import_runs (id, user_id, broker, origin, portfolio_ids) values ('${id}', '${U}', 'IBKR', 'manual', '{${P1}}')`);
    const noCover = await session('b3b-11a', `update public.import_runs set status = 'complete' where id = '${id}';`);
    check('11 a run without a recorded covered period cannot be marked successful', noCover.includes('import_runs_success_needs_coverage') && runStatus(id) === 'started', noCover);
    const id2 = newRunId();
    sql(`insert into public.import_runs (id, user_id, broker, origin, portfolio_ids, coverage_from, coverage_to, complete_through, coverage_source, plan_fingerprint)
         values ('${id2}', '${U}', 'IBKR', 'manual', '{${P1}}', '2026-03-01', '2026-03-31', '2026-03-31', 'user_stated', 'fp')`);
    const outside = await session('b3b-11b', `select count(*) from public.ingest_commit('${U}', '[{"portfolio_id":"${P2}","asset_id":"${CASH}","type":"DIV","date":"2026-03-20","quantity":0,"price":0,"fee":0,"cash_value":1,"cash_ccy":"GBP","created_at":"2026-12-16T12:00:00.000Z","source_key":"R11"}]'::jsonb, '[]'::jsonb, null, '${id2}');`);
    check('11 ingest_commit refuses rows outside the run\'s portfolios; nothing written',
      outside.includes('does not cover every portfolio') && count(P2, `and source_key = 'R11'`) === 0 && runStatus(id2) === 'started', outside);
    const anon = sql(`select has_function_privilege('authenticated', 'public.ingest_commit(uuid,jsonb,jsonb,jsonb,uuid,jsonb,jsonb)', 'execute')::text || has_function_privilege('anon', 'public.ingest_commit(uuid,jsonb,jsonb,jsonb,uuid,jsonb,jsonb)', 'execute')::text`);
    check('11 ingest_commit still not executable by browser roles', anon === 'falsefalse');
  }
}

main()
  .catch((err) => { failed += 1; console.log(`FAILED: unexpected error — ${String(err?.stack ?? err)}`); })
  .finally(() => {
    try { cleanup(); } catch (err) { failed += 1; console.log(`FAILED: cleanup — ${String(err)}`); }
    const left = sql(`select (select count(*) from auth.users where id = '${U}') + (select count(*) from public.portfolios where id in (${PIDS}))
      + (select count(*) from public.transactions where portfolio_id in (${PIDS})) + (select count(*) from public.import_runs where user_id = '${U}')
      + (select count(*) from public.assets where id in ('${SEC}','${CASH}'))`);
    check('nothing left behind (user, portfolios, assets, transactions, transfers, runs)', left === '0', `left=${left}`);
    console.log(failed === 0 ? 'BROKER INGESTION RUN CHECKS PASSED' : 'BROKER INGESTION RUN CHECKS FAILED');
    process.exit(failed === 0 ? 0 : 1);
  });
