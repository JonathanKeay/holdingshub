// DEV database checks for the native IBKR import (broker ingestion step 2,
// batch 2c): src/lib/ingest/ibkrImport.ts end to end, through the real
// service-role client, the real ingest_commit, the real transfer recording and
// the configured protected report store (HOLDINGSHUB_REPORT_STORE).
//
// LOCAL DEV DATABASE ONLY. Refuses to run unless the configured Supabase URL
// is local and the report store is set.
//
// Synthetic data only: two throwaway auth users, four portfolios linked to the
// synthetic accounts SYNTH-ISA / SYNTH-TRD, one synthetic security (ZZ2CA),
// synthetic reports. Transactions use the shared CASH.GBP asset (as every IBKR
// cash row does) but no existing row is read for content or changed. Everything
// created is removed at the end, also on failure: transfers, transactions,
// acknowledgements, runs, portfolios, the asset, the users and the synthetic
// report files this run added to the store.
//
// Run (from the repo root):  npx tsx tests/db/broker-ingestion-ibkr.check.ts
// Prints "BROKER INGESTION IBKR CHECKS PASSED"; exits 1 on any failure.

import { readFileSync, existsSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// ---------------------------------------------------------------- environment (before the app modules load)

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
if (!e.HOLDINGSHUB_REPORT_STORE) { console.error('Refusing to run: HOLDINGSHUB_REPORT_STORE is not set in .env.local.'); process.exit(1); }
process.env.HOLDINGSHUB_REPORT_STORE = e.HOLDINGSHUB_REPORT_STORE;
// Module-level browser clients elsewhere in the app get the local URL too (never used here).
process.env.NEXT_PUBLIC_SUPABASE_URL ??= URL_;
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??= e.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? 'unused';

const CONTAINER = 'supabase_db_holdingshub';
const U1 = '00000000-0000-0000-0000-000000002c01';
const U2 = '00000000-0000-0000-0000-000000002c02';
const PISA = '00000000-0000-0000-0000-000000002ca1';
const PTRD = '00000000-0000-0000-0000-000000002ca2';
const QISA = '00000000-0000-0000-0000-000000002cb1';
const QTRD = '00000000-0000-0000-0000-000000002cb2';
const SEC = '00000000-0000-0000-0000-000000002cf1';
const PIDS = `'${PISA}','${PTRD}','${QISA}','${QTRD}'`;
const TODAY = '2026-12-17';

function sql(q: string): string {
  return execFileSync('docker', ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-At', '-q'],
    { input: q, encoding: 'utf8' }).trim();
}

let failed = 0;
function check(label: string, ok: boolean, detail: unknown = '') {
  if (ok) console.log(`ok: ${label}`);
  else { failed += 1; console.log(`FAILED: ${label}${detail ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`); }
}

const storeRoot = e.HOLDINGSHUB_REPORT_STORE;
const storedBefore = new Set<string>();
const storedByRun = new Set<string>();

function cleanup() {
  sql(`delete from public.transfers where in_transaction_id in (select id from public.transactions where portfolio_id in (${PIDS}))
          or out_transaction_id in (select id from public.transactions where portfolio_id in (${PIDS}));
       delete from public.transactions where portfolio_id in (${PIDS});
       delete from public.import_acknowledgements where portfolio_id in (${PIDS});
       delete from public.import_runs where user_id in ('${U1}','${U2}');
       delete from public.portfolios where id in (${PIDS});
       delete from public.assets where id = '${SEC}';
       delete from auth.users where id in ('${U1}','${U2}');`);
  for (const sha of storedByRun) {
    const f = path.join(storeRoot, sha);
    if (!storedBefore.has(sha) && existsSync(f)) unlinkSync(f);
  }
}

async function main() {
  const { createClient } = await import('@supabase/supabase-js');
  const { previewIbkrImport, confirmIbkrImport, acknowledgeIbkrReviewItems } = await import('@/lib/ingest/ibkrImport');
  const { storeReport } = await import('@/lib/ingest/reportStore');
  const { importPositions } = await import('@/lib/ingest/commit');
  const F = await import('../ingest/ibkrFixtures');
  const { ISA, TRD, twoAccounts, trade, cash, fx, xfer, bytes, accountSet } = F;
  type Rows = import('../ingest/ibkrFixtures').Rows;

  const sb: any = createClient(URL_, e.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });

  // ---- clients that simulate faults (the database itself is real)
  let rpcCalls = 0;
  const counting = (inner: any, after?: () => void): any => new Proxy(inner, {
    get: (t, k) => (k === 'rpc' ? async (n: string, a: any) => { rpcCalls += 1; const r = await t.rpc(n, a); after?.(); return r; } : t[k]),
  });
  /** First select on transactions after the commit returns an error (a lost read). */
  const failingReadAfterCommit = (): any => {
    let committed = false; let failedOnce = false;
    const base = counting(sb, () => { committed = true; });
    return new Proxy(base, {
      get: (t, k) => k !== 'from' ? t[k] : (table: string) => {
        const q = t.from(table);
        if (table !== 'transactions' || !committed || failedOnce) return q;
        const wrap = (x: any): any => new Proxy(x, {
          get: (o, p) => p === 'then'
            ? (res: any, rej: any) => { failedOnce = true; return Promise.resolve({ data: null, error: { code: '08006', message: 'simulated lost read' } }).then(res, rej); }
            : typeof o[p] === 'function' ? (...a: any[]) => { const n = o[p](...a); return n && typeof n.then === 'function' ? wrap(n) : n; } : o[p],
        });
        return wrap(q);
      },
    });
  };

  // ---- helpers
  async function stored(b: Buffer) {
    const s = await storeReport(new Uint8Array(b));
    if (!s.alreadyStored) storedByRun.add(s.sha256); else if (!storedByRun.has(s.sha256)) storedBefore.add(s.sha256);
    return s;
  }
  // The user's explicit coverage confirmations, sent identically with preview and confirm (amendment 2026-12-17).
  let conf: { noActivity?: string[]; acceptStatedCoverage?: boolean } | undefined;
  const RELY = { acceptStatedCoverage: true };
  async function preview(user: string, b: Buffer, period: { from: string; to: string }, client: any = sb) {
    const s = await stored(b);
    const p = await previewIbkrImport({ supabase: client, userId: user, statedPeriod: period, today: TODAY, confirmations: conf,
      report: { bytes: new Uint8Array(b), sha256: s.sha256, filename: 'synthetic.csv' } });
    return { p, sha: s.sha256 };
  }
  const confirm = (user: string, sha: string, period: { from: string; to: string }, runId: string, fp: string, client: any = sb) =>
    confirmIbkrImport({ supabase: client, userId: user, statedPeriod: period, today: TODAY, confirmations: conf, runId, reportSha256: sha, approvedFingerprint: fp });
  const verifiedPositions = async (u: string, pids: string[]) => importPositions(sb, u, pids, { verifiedOnly: true });
  const count = (pids: string, extra = '') => Number(sql(`select count(*) from public.transactions where portfolio_id in (${pids}) ${extra}`));
  const runRow = (id: string) => JSON.parse(sql(`select row_to_json(r) from public.import_runs r where id = '${id}'`) || 'null');
  let runSeq = 0;
  const newRunId = () => `00000000-0000-0000-0000-000000002e${String(++runSeq).padStart(2, '0')}`;
  const positions = async (u: string, pids: string[]) => importPositions(sb, u, pids);
  const syn = (r: Record<string, string>) => ({ ...r, Symbol: r.Symbol === 'ACME' ? 'ZZ2CA' : r.Symbol, Description: r.Description?.replace('ACME', 'ZZ2C ALPHA') });

  // ---- synthetic reports
  const MAR = { from: '2026-03-01', to: '2026-03-31' };
  const isaA: Rows = {
    Trades: [syn(trade({ TradeID: 'ZZ2C-1001' }))],
    ForexPL: [fx({ ReportDate: '2026-03-02', 'RealizedP/L': '0.1' })],
    CashTxn: [syn(cash({ 'Date/Time': '2026-03-05', Amount: '4.2' }))],
    Transfers: [syn(xfer({ AccountAlias: ISA, Quantity: '5', PositionAmount: '60', PositionAmountInBase: '48', DateTime: '2026-03-20;09:00:00' }))],
  };
  const trdA: Rows = {
    Trades: [syn(trade({ AccountAlias: TRD, TradeID: 'ZZ2C-1002', DateTime: '2026-03-03;11:00:00' }))],
    ForexPL: [fx({ AccountAlias: TRD, ReportDate: '2026-03-03', DateTime: '2026-03-03;11:00:00', 'RealizedP/L': '-0.4' })],
    CashTxn: [cash({ AccountAlias: TRD, Type: 'Broker Interest Received', Symbol: '', 'Date/Time': '2026-03-04', Amount: '1.5', CurrencyPrimary: 'GBP', FXRateToBase: '1', Description: 'GBP CREDIT INT' })],
    Transfers: [syn(xfer({ AccountAlias: TRD, Quantity: '-5', PositionAmount: '-60', PositionAmountInBase: '-48', DateTime: '2026-03-20;09:00:00' }))],
  };
  const reportA = twoAccounts(isaA, trdA);
  const month = (m: string, isaAmount: string, trdAmount: string) => twoAccounts(
    { CashTxn: [syn(cash({ 'Date/Time': `2026-${m}-06`, Amount: isaAmount }))] },
    { CashTxn: [cash({ AccountAlias: TRD, Type: 'Broker Interest Received', Symbol: '', 'Date/Time': `2026-${m}-04`, Amount: trdAmount, CurrencyPrimary: 'GBP', FXRateToBase: '1', Description: 'GBP CREDIT INT' })] });
  const period = (m: string, last: string) => ({ from: `2026-${m}-01`, to: `2026-${m}-${last}` });

  // ---- setup
  cleanup();
  sql(`insert into auth.users (id, aud, role, email) values
         ('${U1}','authenticated','authenticated','b2c-ibkr-check-1@example.invalid'),
         ('${U2}','authenticated','authenticated','b2c-ibkr-check-2@example.invalid');
       insert into public.portfolios (id, name, import_name, base_currency, user_id, ingest_baseline, broker_account_ref) values
         ('${PISA}','ZZ 2C ISA','ZZ2C ISA STK','GBP','${U1}','2026-02-28','IBKR:${ISA}'),
         ('${PTRD}','ZZ 2C TRD','ZZ2C TRD STK','GBP','${U1}','2026-02-28','IBKR:${TRD}'),
         ('${QISA}','ZZ 2C ISA (history)','ZZ2C ISA STK','GBP','${U2}','2026-02-28','IBKR:${ISA}'),
         ('${QTRD}','ZZ 2C TRD (history)','ZZ2C TRD STK','GBP','${U2}','2026-02-28','IBKR:${TRD}');
       insert into public.assets (id, ticker, name, currency) values ('${SEC}','ZZ2CA','Batch 2c check security','USD');`);
  const U1P = `'${PISA}','${PTRD}'`; const U2P = `'${QISA}','${QTRD}'`;

  // 1. Preview, then confirm: every row once, keyed; transfers recorded; read-back verified; position advanced.
  {
    const writesBefore = sql(`select count(*) from public.import_runs where user_id = '${U1}'`) + '/' + count(U1P);
    const { p, sha } = await preview(U1, reportA, MAR);
    const f = path.join(storeRoot, sha);
    check('1 preview ready for both accounts; plan 8 new (BUY, FXM, DIV, TIN; BUY, FXM, INT, TOT)', p.status === 'ready' && p.plan?.counts.new === 8, p.status === 'ready' ? p.plan?.counts : p.stop);
    check('1 preview wrote nothing to the database', sql(`select count(*) from public.import_runs where user_id = '${U1}'`) + '/' + count(U1P) === writesBefore);
    check('1 original report kept in the protected store: owner-only, read-only, named by SHA-256',
      existsSync(f) && (statSync(f).mode & 0o777) === 0o400 && (statSync(storeRoot).mode & 0o777) === 0o700);
    const runId = newRunId();
    const out = await confirm(U1, sha, MAR, runId, p.fingerprint!);
    const run = runRow(runId);
    check('1 confirm complete: 8 rows, each with a broker source key', out.status === 'complete' && count(U1P) === 8 && count(U1P, `and source_key ~ '^(id|ct):IBKR:'`) === 8, out);
    check('1 security TIN and TOT recorded as transfers (cash rows excluded)',
      (run.transfer_transaction_ids ?? []).length === 2 && Number(sql(`select count(*) from public.transfers tr join public.transactions t on t.id in (tr.in_transaction_id, tr.out_transaction_id) where t.portfolio_id in (${U1P})`)) >= 1, run.transfer_transaction_ids);
    const cov = run.reconciliation?.report?.coverage;
    check('1 run records the stored report and keeps requested coverage, observed activity and verification apart',
      run.report_path === f && run.coverage_source === 'user_stated' && run.coverage_from === '2026-03-01' && run.complete_through === '2026-03-31'
      && run.reconciliation?.report?.statedPeriod?.to === '2026-03-31' && cov?.verified === false && cov?.acceptedThrough === '2026-03-31'
      && cov?.observedActivity?.find((a: any) => a.portfolioId === PISA)?.lastActivity === '2026-03-20' && cov?.observedActivity?.find((a: any) => a.portfolioId === PTRD)?.rows === 4
      && Array.isArray(run.reconciliation?.report?.controls?.accounts) && run.reconciliation.report.controls.accounts.length === 2, run);
    check('1 read-back verified all 8 committed rows', run.reconciliation?.readback?.ok === true && run.reconciliation.readback.rows === 8, run.reconciliation?.readback);
    const pos = await positions(U1, [PISA, PTRD]);
    check('1 accepted position advanced to the stated end for both accounts', pos[PISA] === '2026-03-31' && pos[PTRD] === '2026-03-31', pos);
    const vpos = await verifiedPositions(U1, [PISA, PTRD]);
    check('1 the stated end does not advance the verified position', vpos[PISA] === null && vpos[PTRD] === null, vpos);

    // 2. The same report again: nothing new.
    const again = await preview(U1, reportA, MAR);
    const out2 = await confirm(U1, again.sha, MAR, newRunId(), again.p.fingerprint!);
    check('2 same report again: all 8 already imported, run nothing_new, no new row, stored once',
      again.p.plan?.counts.already_imported === 8 && out2.status === 'nothing_new' && count(U1P) === 8 && again.sha === sha, { counts: again.p.plan?.counts, out2 });
  }

  // 4–5 use U2's "history": unkeyed copies of the same March rows, as an earlier CSV import would have stored them.
  sql(`insert into public.transactions (portfolio_id, asset_id, type, date, quantity, price, fee, cash_value, cash_ccy, settle_value, settle_ccy,
         cash_fx_to_portfolio, split_factor, notes, created_at, gbp_value)
       select case portfolio_id when '${PISA}' then '${QISA}'::uuid else '${QTRD}'::uuid end, asset_id, type, date, quantity, price, fee, cash_value, cash_ccy,
         settle_value, settle_ccy, cash_fx_to_portfolio, split_factor, notes, created_at - interval '30 days', gbp_value
       from public.transactions where portfolio_id in (${U1P}) order by created_at;
       update public.transactions set cash_value = 0 where portfolio_id = '${QISA}' and type = 'TIN';`);

  // 3. Overlapping report (15 March – 30 April): the overlap is recognised, only April is added.
  {
    const isaB: Rows = { Transfers: isaA.Transfers, CashTxn: [syn(cash({ 'Date/Time': '2026-04-06', Amount: '2.1' }))], ForexPL: [fx({ ReportDate: '2026-04-02', DateTime: '2026-04-02;10:00:00', 'RealizedP/L': '0.3' })] };
    const trdB: Rows = { Transfers: trdA.Transfers, CashTxn: [cash({ AccountAlias: TRD, Type: 'Broker Interest Received', Symbol: '', 'Date/Time': '2026-04-03', Amount: '0.9', CurrencyPrimary: 'GBP', FXRateToBase: '1', Description: 'GBP CREDIT INT' })] };
    const per = { from: '2026-03-15', to: '2026-04-30' };
    // Verified coverage ends at the baseline (28 Feb); only the stated March run reaches 15 March.
    const unconfirmed = await preview(U1, twoAccounts(isaB, trdB), per);
    const refused = await confirm(U1, unconfirmed.sha, per, newRunId(), unconfirmed.p.fingerprint!);
    check('3 without the user\'s confirmation the report is held (coverage_unverified), nothing written',
      unconfirmed.p.status === 'held' && unconfirmed.p.plan?.holds.every((h) => h.code === 'coverage_unverified') && unconfirmed.p.plan?.holds.length === 2
      && refused.code === 'plan_not_ready' && count(U1P) === 8, { status: unconfirmed.p.status, holds: unconfirmed.p.plan?.holds, refused });
    conf = RELY;
    const { p, sha } = await preview(U1, twoAccounts(isaB, trdB), per);
    const out = await confirm(U1, sha, per, newRunId(), p.fingerprint!);
    const pos = await positions(U1, [PISA, PTRD]);
    check('3 overlapping report: 2 overlap rows already imported, 3 new, nothing duplicated',
      p.plan?.counts.already_imported === 2 && p.plan?.counts.new === 3 && out.status === 'complete' && count(U1P) === 11
      && Number(sql(`select count(*) from (select portfolio_id, source_key from public.transactions where portfolio_id in (${U1P}) group by 1,2 having count(*) > 1) d`)) === 0,
      { counts: p.plan?.counts, out });
    check('3 with the confirmation: accepted position advanced to 30 April, verified position unchanged, reliance recorded',
      pos[PISA] === '2026-04-30' && pos[PTRD] === '2026-04-30' && (await verifiedPositions(U1, [PISA]))[PISA] === null
      && runRow(out.runId).reconciliation?.report?.coverage?.reliesOnStatedCoverage === true, pos);
    conf = undefined;
  }

  // 4. Historical rows: exact matches are adopted (source_key only); the one pre-C15-style row is held for review.
  {
    const { p, sha } = await preview(U2, reportA, MAR);
    const tin = p.plan?.rows.find((r) => r.type === 'TIN');
    check('4 history: 7 exact matches to adopt, 1 near match (cash_value only) held, nothing new',
      p.status === 'held' && p.plan?.counts.adopt === 7 && p.plan?.counts.new === 0 && tin?.reason === 'near_match'
      && JSON.stringify(tin?.differingFields) === '["cash_value"]', { counts: p.plan?.counts, tin });
    const runId = newRunId();
    const out = await confirm(U2, sha, MAR, runId, p.fingerprint!);
    check('4 a held plan cannot be confirmed; nothing written', out.status === 'failed' && count(U2P, 'and source_key is not null') === 0, out);

    // 5. Acknowledgement concurrency gap: a change landing between the re-check and the write.
    const tinId = tin!.transactionId!;
    const raceClient = new Proxy(sb, {
      get: (t: any, k) => k !== 'from' ? t[k] : (table: string) => {
        const q = t.from(table);
        if (table !== 'import_acknowledgements') return q;
        return new Proxy(q, { get: (o: any, m) => m !== 'upsert' ? o[m] : (...a: any[]) => {
          sql(`update public.transactions set price = price + 1 where id = '${tinId}'`); // the concurrent change
          return o.upsert(...a);
        } });
      },
    });
    const ackArgs = (fp: string, client: any) => ({ supabase: client, userId: U2, statedPeriod: MAR, today: TODAY, reportSha256: sha,
      approvedFingerprint: fp, items: [{ portfolioId: QISA, key: tin!.sourceKey!, withExisting: true }], note: 'Recorded before C15 with cash value 0; already held.' });
    const rec = await acknowledgeIbkrReviewItems(ackArgs(p.fingerprint!, raceClient));
    const afterRace = (await preview(U2, reportA, MAR)).p;
    check('5 a change landing inside the gap: the acknowledgement is stored, but does not apply to the changed row',
      rec.status === 'recorded' && Number(sql(`select count(*) from public.import_acknowledgements where portfolio_id = '${QISA}'`)) === 2
      && afterRace.plan?.acknowledgementsApplied === 0 && afterRace.plan?.acknowledgementsNotApplied === 2 && afterRace.status === 'held',
      { rec, applied: afterRace.plan?.acknowledgementsApplied, notApplied: afterRace.plan?.acknowledgementsNotApplied });
    const [c1, c2] = await Promise.all([acknowledgeIbkrReviewItems(ackArgs(afterRace.fingerprint!, sb)), acknowledgeIbkrReviewItems(ackArgs(afterRace.fingerprint!, sb))]);
    check('5 two identical acknowledgements at once: both succeed, stored once (one pair)',
      c1.status === 'recorded' && c2.status === 'recorded' && Number(sql(`select count(*) from public.import_acknowledgements where portfolio_id = '${QISA}'`)) === 4, { c1, c2 });
    sql(`update public.transactions set price = price - 1 where id = '${tinId}'`);
    const restored = (await preview(U2, reportA, MAR)).p;
    check('5 values back as reviewed: the first pair applies again, the second (other values) does not; plan ready',
      restored.status === 'ready' && restored.plan?.acknowledgementsApplied === 2 && restored.plan?.acknowledgementsNotApplied === 2, restored.plan?.counts);

    // 4b. Confirm the adoption: only source_key changes on the adopted rows; the acknowledged row is untouched and not imported.
    const before = sql(`select md5(string_agg((to_jsonb(t) - 'source_key')::text, E'\\n' order by t.id)) from public.transactions t where portfolio_id in (${U2P})`);
    const tinBefore = sql(`select md5(to_jsonb(t)::text) from public.transactions t where id = '${tinId}'`);
    const runId2 = newRunId();
    const out2 = await confirm(U2, sha, MAR, runId2, restored.fingerprint!);
    const after = sql(`select md5(string_agg((to_jsonb(t) - 'source_key')::text, E'\\n' order by t.id)) from public.transactions t where portfolio_id in (${U2P})`);
    check('4 adoption confirmed: 7 keys written, no row inserted, every other column unchanged, read-back verified',
      out2.status === 'complete' && count(U2P) === 8 && count(U2P, 'and source_key is not null') === 7 && before === after
      && runRow(runId2).reconciliation?.readback?.ok === true, { out2, n: count(U2P), keyed: count(U2P, 'and source_key is not null') });
    check('4 the acknowledged historical row is unchanged and was not imported again',
      sql(`select md5(to_jsonb(t)::text) from public.transactions t where id = '${tinId}'`) === tinBefore && count(`'${QISA}'`, `and type = 'TIN'`) === 1);
  }

  // 6. Failures and safe retries (consecutive monthly reports: the user relies on the stated coverage of the earlier ones).
  conf = RELY;
  {
    // 6a. Reply lost after the commit landed: recovered; a retry of the same run writes nothing more.
    const { p, sha } = await preview(U1, month('05', '3.3', '0.7'), period('05', '31'));
    const runId = newRunId();
    const lost = new Proxy(sb, { get: (t: any, k) => (k === 'rpc' ? async (n: string, a: any) => { await t.rpc(n, a); throw new Error('fetch failed'); } : t[k]) });
    const out = await confirm(U1, sha, period('05', '31'), runId, p.fingerprint!, lost);
    const retry = await confirm(U1, sha, period('05', '31'), runId, p.fingerprint!);
    check('6a commit landed, reply lost: recovered as complete; same-run retry adds nothing',
      out.status === 'complete' && retry.status === 'complete' && count(U1P) === 13, { out, retry, n: count(U1P) });

    // 6b. Commit never reached the database: failed, nothing written; a fresh run then succeeds.
    const june = await preview(U1, month('06', '1.1', '0.6'), period('06', '30'));
    const never = new Proxy(sb, { get: (t: any, k) => (k === 'rpc' ? async () => { throw new Error('fetch failed'); } : t[k]) });
    const f1 = await confirm(U1, june.sha, period('06', '30'), newRunId(), june.p.fingerprint!, never);
    const pos1 = await positions(U1, [PISA, PTRD]);
    const again = await preview(U1, month('06', '1.1', '0.6'), period('06', '30'));
    const ok = await confirm(U1, again.sha, period('06', '30'), newRunId(), again.p.fingerprint!);
    check('6b commit never landed: failed (no_response), nothing written, position unchanged; a new run completes',
      f1.status === 'failed' && f1.code === 'no_response' && pos1[PISA] === '2026-05-31' && ok.status === 'complete' && count(U1P) === 15, { f1, pos1, ok });

    // 6c. Data changed after the preview: stale, nothing written.
    const july = await preview(U1, month('07', '2.2', '0.5'), period('07', '31'));
    sql(`insert into public.transactions (portfolio_id, asset_id, type, date, quantity, price, fee, cash_value, cash_ccy, notes)
         select '${PISA}', id, 'DEP', '2026-07-15', 1, 10, 0, 10, 'GBP', 'ZZ2C manual deposit' from public.assets where ticker = 'CASH.GBP' limit 1`);
    const stale = await confirm(U1, july.sha, period('07', '31'), newRunId(), july.p.fingerprint!);
    check('6c data changed since the preview: refused as stale, nothing imported', stale.status === 'failed' && stale.code === 'stale_plan' && count(U1P, `and date >= '2026-07-01'`) === 1, stale);
    sql(`delete from public.transactions where portfolio_id = '${PISA}' and notes = 'ZZ2C manual deposit'`);

    // 6d. Reports refused whole: nothing stored in the database.
    const runs0 = sql(`select count(*) from public.import_runs where user_id = '${U1}'`);
    const bad = await preview(U1, twoAccounts({ CashTxn: [syn(cash({ 'Date/Time': '2026-07-06', Amount: '-4.2' }))] }, { CashTxn: trdA.CashTxn!.map((c) => ({ ...c, 'Date/Time': '2026-07-04' })) }), period('07', '31'));
    const isaOnly = await preview(U1, bytes(accountSet({ CashTxn: [syn(cash({ 'Date/Time': '2026-07-06' }))] })), period('07', '31'));
    const notEnded = await preview(U1, month('07', '2.2', '0.5'), { from: '2026-07-01', to: TODAY });
    check('6d invalid row (C3), single-account report and an unfinished period are refused; no run, no row',
      bad.p.stop?.code === 'rows_not_valid' && isaOnly.p.stop?.code === 'account_missing' && notEnded.p.stop?.code === 'period_not_complete'
      && sql(`select count(*) from public.import_runs where user_id = '${U1}'`) === runs0 && count(U1P, `and date >= '2026-07-01'`) === 0,
      [bad.p.stop?.code, isaOnly.p.stop?.code, notEnded.p.stop?.code]);
  }

  // 7. Read-back cannot be done (lost read): run stays committed, position unchanged; the same run then completes.
  {
    const { p, sha } = await preview(U1, month('07', '2.2', '0.5'), period('07', '31'));
    const runId = newRunId();
    rpcCalls = 0;
    const out = await confirm(U1, sha, period('07', '31'), runId, p.fingerprint!, failingReadAfterCommit());
    const pos = await positions(U1, [PISA, PTRD]);
    check('7 read-back failed: run left committed, import position not advanced', out.status === 'committed' && out.code === 'readback_failed' && runRow(runId).status === 'committed' && pos[PISA] === '2026-06-30', { out, pos });
    const retry = await confirm(U1, sha, period('07', '31'), runId, p.fingerprint!, counting(sb));
    const pos2 = await positions(U1, [PISA, PTRD]);
    check('7 same run retried: read-back passes, complete, committed once, position advanced', retry.status === 'complete' && rpcCalls === 1 && count(U1P) === 17 && pos2[PISA] === '2026-07-31', { retry, rpcCalls, n: count(U1P) });
  }

  // 8. Read-back finds stored values that differ from the plan: run held, no position, no duplicate, portfolios blocked.
  {
    const { p, sha } = await preview(U1, month('08', '5.5', '0.4'), period('08', '31'));
    const runId = newRunId();
    rpcCalls = 0;
    const tamper = counting(sb, () => { sql(`update public.transactions set cash_value = cash_value + 1 where portfolio_id = '${PISA}' and date = '2026-08-06'`); });
    const out = await confirm(U1, sha, period('08', '31'), runId, p.fingerprint!, tamper);
    const run = runRow(runId);
    const pos = await positions(U1, [PISA, PTRD]);
    check('8 stored values differ from the plan: run held (readback_mismatch) with the problem recorded',
      out.status === 'held' && out.code === 'readback_mismatch' && run.status === 'held' && run.reconciliation?.readback?.ok === false
      && (run.reconciliation.readback.problems ?? []).some((x: string) => x.includes('differ')), { out, readback: run.reconciliation?.readback });
    check('8 a held run does not advance the import position', pos[PISA] === '2026-07-31' && pos[PTRD] === '2026-07-31', pos);
    const n = count(U1P);
    const retry = await confirm(U1, sha, period('08', '31'), runId, p.fingerprint!, counting(sb));
    check('8 the same run retried: still held, not committed again, no duplicate row', retry.status === 'held' && rpcCalls === 1 && count(U1P) === n, { retry, rpcCalls });
    const next = await preview(U1, month('09', '1.0', '0.3'), period('09', '30'));
    const blocked = await confirm(U1, next.sha, period('09', '30'), newRunId(), next.p.fingerprint!, counting(sb));
    check('8 a new run for the held portfolios is refused (portfolio_held); nothing written', blocked.code === 'portfolio_held' && rpcCalls === 1 && count(U1P) === n, blocked);
  }

  // 9. An overstated period with a dormant account (U2, accepted through 31 March, verified only through the baseline).
  {
    const APR_SEP = { from: '2026-04-01', to: '2026-09-30' }; // stated; the file really holds one April row
    const dormantReport = twoAccounts({ CashTxn: [syn(cash({ 'Date/Time': '2026-04-16', Amount: '1.7' }))] }, {});
    conf = RELY;
    const missing = await preview(U2, dormantReport, APR_SEP);
    check('9 an account without rows is refused as missing unless the user confirms it had no activity', missing.p.stop?.code === 'account_missing', missing.p.stop);
    conf = { ...RELY, noActivity: [QTRD] };
    const { p, sha } = await preview(U2, dormantReport, APR_SEP);
    const runId = newRunId();
    const out = await confirm(U2, sha, APR_SEP, runId, p.fingerprint!);
    const cov = runRow(runId)?.reconciliation?.report?.coverage;
    const isaAct = cov?.observedActivity?.find((a: any) => a.portfolioId === QISA);
    const trdAct = cov?.observedActivity?.find((a: any) => a.portfolioId === QTRD);
    check('9 confirmed dormant account: imported without warnings; activity recorded as information, the dormant account as the user\'s confirmation',
      p.status === 'ready' && (p.plan?.holds ?? []).length === 0 && out.status === 'complete'
      && isaAct?.lastActivity === '2026-04-16' && trdAct?.rows === 0 && trdAct?.noActivity === 'user_confirmed' && cov?.verified === false, { out, cov });
    const acc = await positions(U2, [QISA, QTRD]);
    const ver = await verifiedPositions(U2, [QISA, QTRD]);
    check('9 the overstated end is accepted (30 Sep) but never verified', acc[QISA] === '2026-09-30' && acc[QTRD] === '2026-09-30' && ver[QISA] === null && ver[QTRD] === null, { acc, ver });

    const OCT = period('10', '31');
    conf = undefined;
    const n = count(U2P);
    const oct = await preview(U2, month('10', '1.2', '0.2'), OCT);
    const octOut = await confirm(U2, oct.sha, OCT, newRunId(), oct.p.fingerprint!);
    check('9 the next report is held: the gap since the verified position cannot be concealed; nothing written',
      oct.p.status === 'held' && (oct.p.plan?.holds ?? []).every((h) => h.code === 'coverage_unverified') && octOut.code === 'plan_not_ready' && count(U2P) === n,
      { holds: oct.p.plan?.holds, octOut });
    conf = { ...RELY, noActivity: [] };
    const fuller = twoAccounts(
      { CashTxn: [syn(cash({ 'Date/Time': '2026-04-16', Amount: '1.7' })), syn(cash({ 'Date/Time': '2026-06-09', Amount: '2.9' }))] },
      { CashTxn: [cash({ AccountAlias: TRD, Type: 'Broker Interest Received', Symbol: '', 'Date/Time': '2026-07-02', Amount: '0.8', CurrencyPrimary: 'GBP', FXRateToBase: '1', Description: 'GBP CREDIT INT' })] });
    const re = await preview(U2, fuller, { from: '2026-04-01', to: '2026-10-31' });
    const newDates = (re.p.plan?.rows ?? []).filter((r) => r.outcome === 'new').map((r) => r.date).sort();
    check('9 a report that really covers the period finds the rows the overstated report never contained',
      re.p.status === 'ready' && re.p.plan?.counts.already_imported === 1 && JSON.stringify(newDates) === '["2026-06-09","2026-07-02"]', { status: re.p.status, counts: re.p.plan?.counts, newDates });
    conf = undefined;
  }
}

main()
  .catch((err) => { failed += 1; console.log(`FAILED: unexpected error — ${String(err?.stack ?? err)}`); })
  .finally(() => {
    try { cleanup(); } catch (err) { failed += 1; console.log(`FAILED: cleanup — ${String(err)}`); }
    const left = sql(`select (select count(*) from auth.users where id in ('${U1}','${U2}')) + (select count(*) from public.portfolios where id in (${PIDS}))
      + (select count(*) from public.transactions where portfolio_id in (${PIDS})) + (select count(*) from public.import_runs where user_id in ('${U1}','${U2}'))
      + (select count(*) from public.import_acknowledgements where portfolio_id in (${PIDS})) + (select count(*) from public.assets where id = '${SEC}')`);
    const files = [...storedByRun].filter((s) => existsSync(path.join(storeRoot, s))).length;
    check('nothing left behind (users, portfolios, asset, transactions, transfers, acknowledgements, runs, report files)', left === '0' && files === 0, `rows=${left} files=${files}`);
    console.log(failed === 0 ? 'BROKER INGESTION IBKR CHECKS PASSED' : 'BROKER INGESTION IBKR CHECKS FAILED');
    process.exit(failed === 0 ? 0 : 1);
  });
