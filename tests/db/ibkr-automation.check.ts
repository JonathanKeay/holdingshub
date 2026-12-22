// DEV database checks for IBKR automation AUTO mode (broker ingestion step 4,
// Step 5): src/lib/ingest/ibkrAuto.ts end to end through the real
// service-role client (PostgREST), the real ingest_commit with the automation
// guard (migration 20261222090000), the real ledger_fingerprint, the real
// JSON filters on import_runs.reconciliation, and the configured protected
// report store.
//
// LOCAL DEV DATABASE ONLY. Refuses to run unless the configured Supabase URL
// is local and the report store is set.
//
// Synthetic data only: one throwaway auth user, two portfolios linked to the
// synthetic account numbers U1000001 / U1000002, two synthetic securities
// (ZZ5A, ZZ5B.L), synthetic reports. No automation decision is ever
// committed (decisions are add-only): the job's pause writes are refused by
// a client wrapper, and the pause refusals of ingest_commit are checked in
// tests/db/automation-commit-guard.check.sql (rolled back). Everything created
// is removed at the end, also on failure.
//
// Run (from the repo root):  npx tsx tests/db/ibkr-automation.check.ts
// Prints "IBKR AUTOMATION CHECKS PASSED"; exits 1 on any failure.

import { readFileSync, existsSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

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
process.env.NEXT_PUBLIC_SUPABASE_URL ??= URL_;
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??= e.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? 'unused';

const CONTAINER = 'supabase_db_holdingshub';
const U = '00000000-0000-0000-0000-000000005a01';
const PISA = '00000000-0000-0000-0000-000000005aa1';
const PTRD = '00000000-0000-0000-0000-000000005aa2';
const SA = '00000000-0000-0000-0000-000000005af1';
const SB = '00000000-0000-0000-0000-000000005af2';
const SEED = ['00000000-0000-0000-0000-000000005ac1', '00000000-0000-0000-0000-000000005ac2', '00000000-0000-0000-0000-000000005ac3'];
const PIDS = `'${PISA}','${PTRD}'`;
/** The synthetic scenario's "now": 15:00 UTC on 1 April 2026 (the reports were generated that morning in New York). */
const NOW = new Date('2026-04-01T15:00:00Z');
const D = '2026-03-31';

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
const addedToStore = new Set<string>();

function cleanup() {
  sql(`delete from public.transfers where in_transaction_id in (select id from public.transactions where portfolio_id in (${PIDS}))
          or out_transaction_id in (select id from public.transactions where portfolio_id in (${PIDS}));
       delete from public.transactions where portfolio_id in (${PIDS});
       delete from public.import_acknowledgements where portfolio_id in (${PIDS});
       delete from public.import_runs where user_id = '${U}';
       delete from public.portfolios where id in (${PIDS});
       delete from public.assets where id in ('${SA}','${SB}');
       delete from auth.users where id = '${U}';`);
  for (const sha of addedToStore) {
    const f = path.join(storeRoot, sha);
    if (existsSync(f)) unlinkSync(f);
  }
}

async function main() {
  const { createClient } = await import('@supabase/supabase-js');
  const { ibkrAutoPreflight, ibkrAutoAttempt } = await import('@/lib/ingest/ibkrAuto');
  const { readBinding, readLedger, recordBinding, unboundAutomatedRuns, latestOkBinding } = await import('@/lib/ingest/automationRuns');
  const { dataFingerprint } = await import('@/lib/ingest/ledgerProjection');
  const { lastBindingReconciliation } = await import('@/lib/ingest/ibkrAutomationControl');
  const { storeReport } = await import('@/lib/ingest/reportStore');
  const { ISA_NO, TRD_NO } = await import('../ingest/ibkrFixtures');
  const { controlBytes, v2Report, CONTROL_ACCOUNTS, NO_ITEMS, ANCHOR_DATE } = await import('../ingest/ibkrControlFixtures');

  const sb: any = createClient(URL_, e.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  /** The service-role client, except that automation decisions are never written (add-only table). */
  const noDecisions = (inner: any): any => new Proxy(inner, {
    get: (t, k) => (k !== 'from' ? (typeof t[k] === 'function' ? t[k].bind(t) : t[k]) : (table: string) => (table !== 'automation_decisions' ? t.from(table)
      : new Proxy(t.from(table), { get: (q, m) => (m === 'insert' ? () => ({ select: () => ({ single: async () => ({ data: null, error: { code: 'P0001', message: 'this check never commits a decision' } }) }) })
        : typeof q[m] === 'function' ? q[m].bind(q) : q[m]) }))),
  });
  const client = noDecisions(sb);
  /** A client that runs `after` once, straight after ingest_commit returns (optionally losing the database for good). */
  const afterCommit = (after: () => void, die = false): any => {
    let done = false; let dead = false;
    return new Proxy(client, { get: (t, k) => {
      if (k === 'rpc') return async (n: string, a: any) => {
        if (dead) throw new Error('connection lost');
        const r = await t.rpc(n, a);
        if (n === 'ingest_commit' && !done) { done = true; after(); if (die) { dead = true; return { data: null, error: { message: 'network: reply lost' } }; } }
        return r;
      };
      if (k === 'from') return (table: string) => { if (dead) throw new Error('connection lost'); return t.from(table); };
      return t[k];
    } });
  };
  /** A client that runs `before` once, just before ingest_commit, and may rewrite its arguments. */
  const beforeCommit = (before: (a: any) => void): any => new Proxy(client, { get: (t, k) => (k !== 'rpc' ? t[k]
    : async (n: string, a: any) => { if (n === 'ingest_commit') before(a); return t.rpc(n, a); }) });

  // ---- synthetic reports: the standard scenario with synthetic securities
  const syn = (b: Buffer) => new Uint8Array(Buffer.from(b.toString('utf8').replace(/ACME/g, 'ZZ5A').replace(/POLB/g, 'ZZ5B'), 'utf8'));
  const v2 = syn(v2Report());
  const control = syn(controlBytes(CONTROL_ACCOUNTS(), { date: D }));
  const { createHash } = await import('node:crypto');
  const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
  const fetched = (bytes: Uint8Array) => ({ bytes, sha256: sha(bytes), source: 'fetched' as const, requestedUtc: '2026-04-01T13:00:05Z', receivedUtc: '2026-04-01T13:00:20Z', alreadyStored: false });

  const SCOPE = { ownerUserId: U, portfolios: [{ id: PISA, importName: 'ZZ5 ISA STK' }, { id: PTRD, importName: 'ZZ5 TRD STK' }] };
  const START = {
    date: ANCHOR_DATE, source: 'synthetic start',
    balances: { 'ZZ5 ISA STK': { GBP: '500' }, 'ZZ5 TRD STK': { GBP: '10', USD: '200' } },
    acceptedResiduals: { reconciliationDate: '2026-03-30', residuals: { 'ZZ5 ISA STK': { GBP: '0' }, 'ZZ5 TRD STK': { GBP: '0.000001' } } },
  };
  const common = (over: Record<string, unknown> = {}) => ({ supabase: client, scope: SCOPE, now: NOW, attemptId: randomUUID(), start: START, approved: NO_ITEMS, ...over }) as any;
  const preflight = (over: Record<string, unknown> = {}) => ibkrAutoPreflight(common(over));
  const attempt = (over: Record<string, unknown> = {}) => ibkrAutoAttempt({ ...common(), v2: fetched(v2), control: fetched(control), beforeCommit: () => undefined, ...over });
  const runs = () => JSON.parse(sql(`select coalesce(json_agg(r order by r.created_at, r.id), '[]') from public.import_runs r where user_id = '${U}' and origin = 'automated'`));
  const imported = () => Number(sql(`select count(*) from public.transactions where portfolio_id in (${PIDS}) and source_key is not null`));
  const touchSeedNotes = () => sql(`update public.transactions set notes = 'edited elsewhere ${randomUUID()}' where id = '${SEED[0]}'`);

  // ---- setup (the reports are stored after the initial cleanup, which removes what this check added)
  cleanup();
  for (const b of [v2, control]) {
    const s = await storeReport(b);
    if (!s.alreadyStored) addedToStore.add(s.sha256);
  }
  sql(`insert into auth.users (id, aud, role, email) values ('${U}','authenticated','authenticated','s5-auto-check@example.invalid');
       insert into public.portfolios (id, name, import_name, base_currency, user_id, ingest_baseline, broker_account_ref) values
         ('${PISA}','ZZ 5 ISA','ZZ5 ISA STK','GBP','${U}','2026-02-28','IBKR:${ISA_NO}'),
         ('${PTRD}','ZZ 5 TRD','ZZ5 TRD STK','GBP','${U}','2026-02-28','IBKR:${TRD_NO}');
       insert into public.assets (id, ticker, name, currency) values ('${SA}','ZZ5A','Step 5 check security A','USD'), ('${SB}','ZZ5B.L','Step 5 check security B','GBP');
       insert into public.transactions (id, portfolio_id, asset_id, type, date, quantity, price, fee, cash_value, cash_ccy) values
         ('${SEED[0]}','${PTRD}',(select id from public.assets where ticker = 'CASH.GBP'),'DEP','2026-02-01',167.44,1,0,167.44,'GBP'),
         ('${SEED[1]}','${PISA}',(select id from public.assets where ticker = 'CASH.GBP'),'DEP','2026-02-01',500,1,0,500,'GBP'),
         ('${SEED[2]}','${PISA}','${SB}','BUY','2026-01-15',1000,0,0,0,'GBP');`);

  // 1. The fingerprint through PostgREST, and the preflight.
  {
    const fp = await dataFingerprint(client, U, [PISA, PTRD]);
    check('1 ledger_fingerprint through the service-role API: 2 portfolios, 3 transactions', /^[0-9a-f]{64}$/.test(fp.sha256) && fp.portfolios === 2 && fp.transactions === 3, fp);
    const p = await preflight();
    check('1 preflight: nothing to recover, no binding yet: proceed', p.outcome === 'proceed' && p.recovery.length === 0 && p.skip?.skip === false, p);
  }

  // 2. The guard refusals through the real database: nothing written.
  {
    const r = await attempt({ supabase: beforeCommit(() => touchSeedNotes()) });
    check('2 a data change after the projection (notes only: the plan is unchanged) is refused by ingest_commit: ledger_changed',
      r.outcome === 'stopped' && r.reasons[0] === 'ledger_changed' && r.commit?.code === 'ledger_changed' && imported() === 0, { outcome: r.outcome, reasons: r.reasons, commit: r.commit });
    const r2 = await attempt({ supabase: beforeCommit((a) => { a.p_automation = { ...a.p_automation, decision_head: randomUUID() }; }) });
    check('2 a decision head that is not the current one is refused: automation_state_changed',
      r2.outcome === 'stopped' && r2.reasons[0] === 'automation_state_changed' && imported() === 0, { outcome: r2.outcome, reasons: r2.reasons, commit: r2.commit });
    const rs = runs();
    check('2 both refused runs are failed, with their codes, no ledger record and no binding',
      rs.length === 2 && rs.every((x: any) => x.status === 'failed' && !x.reconciliation?.ledger && !x.reconciliation?.binding)
      && rs.map((x: any) => x.error_code).sort().join() === 'automation_state_changed,ledger_changed', rs.map((x: any) => [x.status, x.error_code]));
  }

  // 2b. Step 6 one-time hold, through the real database: new rows held, nothing written but a failed run; a release must match exactly.
  {
    const r = await attempt({ insertionHold: { mode: 'hold' } });
    check('2b the hold keeps the 3 new rows out: nothing imported, a failed insertion_hold run, the exact report and plan recorded',
      r.outcome === 'stopped' && r.reasons[0] === 'insertion_hold' && imported() === 0 && r.commit === null
      && r.hold?.newRows === 3 && r.hold.v2Sha256 === sha(v2) && r.hold.planFingerprint === r.observe?.plan?.fingerprint
      && runs().some((x: any) => x.status === 'failed' && x.error_code === 'insertion_hold'), { outcome: r.outcome, reasons: r.reasons, hold: r.hold });
    const r2 = await attempt({ insertionHold: { mode: 'release', planFingerprint: 'f'.repeat(64) } });
    check('2b a release with a plan that is not the held one is refused: nothing imported', r2.outcome === 'stopped' && r2.reasons[0] === 'hold_plan_changed' && imported() === 0, r2.reasons);
  }

  // 3. Data changed between the commit and the binding: the run stays unreconciled.
  let firstRun = '';
  {
    const r = await attempt({ supabase: afterCommit(() => touchSeedNotes()) });
    firstRun = r.commit?.runId ?? '';
    const run = runs().find((x: any) => x.id === firstRun);
    check('3 the import committed (3 rows), the database recorded the ledger before and after, but no binding',
      r.outcome === 'stopped' && r.reasons[0] === 'data_changed_after_import' && imported() === 3 && run?.status === 'complete'
      && !!readLedger(run) && readBinding(run) === null, { outcome: r.outcome, reasons: r.reasons, status: run?.status });
    check('3 the ledger "before" is the fingerprint the projection used', readLedger(run)?.before === r.observe?.dataFingerprint.before);
    check('3 the reconciled baseline did not move', (await lastBindingReconciliation(client, U)) === null && (await latestOkBinding(client, U, 'IBKR')) === null);
    const unbound = await unboundAutomatedRuns(client, U, 'IBKR');
    check('3 the real JSON filter finds exactly that run as unbound', unbound.length === 1 && unbound[0].id === firstRun, unbound.map((x) => x.id));
  }

  // 4. Recovery refuses while the run's own rows differ from what was committed; nothing else is attempted.
  {
    const rowId = sql(`select id from public.transactions where portfolio_id in (${PIDS}) and source_key is not null order by id limit 1`);
    sql(`update public.transactions set quantity = quantity + 1 where id = '${rowId}'`);
    const p = await preflight();
    check('4 recovery stops: the run\'s rows no longer read back as committed (recovery_failed, at once)',
      p.outcome === 'stopped' && p.reasons[0] === 'recovery_failed' && p.notification?.event === 'recovery_failed' && p.notification.timing === 'prompt' && p.skip === null,
      { outcome: p.outcome, reasons: p.reasons, recovery: p.recovery });
    check('4 the run is kept, still unbound', readBinding(runs().find((x: any) => x.id === firstRun)) === null);
    sql(`update public.transactions set quantity = quantity - 1 where id = '${rowId}'`);
  }

  // 5. Recovery once the rows are as committed: reconciled as the data now is; then skipped.
  {
    const p = await preflight();
    const b = readBinding(runs().find((x: any) => x.id === firstRun));
    check('5 recovery binds the run: OK, recovered, data changed since the commit, rows verified, no projection comparison',
      p.recovery[0]?.result === 'bound' && b?.status === 'ok' && b.recovered === true && b.dataAsCommitted === false && b.equalsProjection === null
      && b.readBack?.ok === true && b.readBack.expectedRows === 3 && b.reconciliationDate === D, { recovery: p.recovery, b });
    check('5 then the skip rule applies (OK binding for the expected date, today\'s control report, unchanged data)', p.outcome === 'skipped', p.skip);
    check('5 the baseline is that binding', (await lastBindingReconciliation(client, U))?.reconciliationDate === D);
    const again = await recordBinding(client, U, firstRun, { ...b!, status: 'mismatch', attemptId: 'later' });
    check('5 a binding is written once: a second write changes nothing (real reconciliation->binding filter)',
      again === false && JSON.stringify(readBinding(runs().find((x: any) => x.id === firstRun))) === JSON.stringify(b));
  }

  // 6. The database lost straight after a commit: the next attempt finishes and binds that run first.
  {
    touchSeedNotes(); // so the preflight would not skip (not needed for the attempt itself)
    const r = await attempt({ supabase: afterCommit(() => undefined, true) });
    const id = r.inflightRunId;
    check('6 the attempt ends unverified, run id kept for recovery', r.outcome === 'stopped' && r.reasons[0] === 'status_unverified' && !!id, { outcome: r.outcome, reasons: r.reasons });
    const run = runs().find((x: any) => x.id === id);
    check('6 the duplicate import recorded nothing new (no new rows), and has no binding', run?.status === 'nothing_new' && imported() === 3 && readBinding(run) === null, run?.status);
    const p = await preflight();
    const b = readBinding(runs().find((x: any) => x.id === id));
    check('6 the next preflight binds it as committed (equal to the projection), then skips',
      p.recovery[0]?.runId === id && b?.status === 'ok' && b.dataAsCommitted === true && b.equalsProjection?.ok === true && p.outcome === 'skipped', { recovery: p.recovery, skip: p.skip });
  }

  // 7. A normal duplicate attempt: nothing new, its own OK binding equal to the projection.
  {
    const r = await attempt();
    const run = runs().find((x: any) => x.id === r.commit?.runId);
    check('7 a further attempt with the same reports: nothing new, OK binding equal to the projection, still 3 rows',
      r.outcome === 'nothing_new' && readBinding(run)?.status === 'ok' && readBinding(run)?.equalsProjection?.ok === true && imported() === 3, { outcome: r.outcome, reasons: r.reasons });
    check('7 the database recorded ledger before == after (nothing changed)', readLedger(run)?.before === readLedger(run)?.after);
    check('7 no account number in any run record', !new RegExp(`${ISA_NO}|${TRD_NO}`).test(JSON.stringify(runs())));
    check('7 no automation decision was written', Number(sql(`select count(*) from public.automation_decisions where user_id = '${U}'`)) === 0);
  }
}

main()
  .catch((err) => { failed += 1; console.log(`FAILED: unexpected error — ${String((err as Error)?.stack ?? err)}`); })
  .finally(() => {
    try { cleanup(); } catch (err) { failed += 1; console.log(`FAILED: cleanup — ${String(err)}`); }
    const left = sql(`select (select count(*) from public.import_runs where user_id = '${U}') + (select count(*) from public.portfolios where id in (${PIDS}))
      + (select count(*) from public.assets where id in ('${SA}','${SB}')) + (select count(*) from auth.users where id = '${U}')`);
    check('nothing left behind', left === '0', left);
    console.log(failed === 0 ? 'IBKR AUTOMATION CHECKS PASSED' : `IBKR AUTOMATION CHECKS FAILED (${failed})`);
    process.exit(failed === 0 ? 0 : 1);
  });
