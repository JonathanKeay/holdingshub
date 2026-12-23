// IBKR automation OBSERVE mode — broker ingestion step 4, Step 3. Synthetic
// reports, in-memory fake database; no real database, report or network.
// docs/BROKER-INGESTION-DESIGN.md §17.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { randomUUID, createHash } from 'node:crypto';
import { FakeDb } from './fakeSupabase';
import { ISA_NO, TRD_NO } from './ibkrFixtures';
import { controlBytes, v2Report, CONTROL_ACCOUNTS, MATERIAL_FX_ACCOUNTS, NO_ITEMS, D, NOW, PISA, PTRD, ACME, POLB, ANCHOR_DATE } from './ibkrControlFixtures';

vi.mock('yahoo-finance2', () => ({ default: { quoteSummary: async () => { throw new Error('offline in tests'); } } }));
vi.mock('@/lib/logo', () => ({ fetchCompanyWeburlFromFinnhub: async () => null }));
vi.mock('@/lib/newAssetDomainEnrichment', () => ({ enrichNewAssetDomain: async () => undefined }));

import {
  observeIbkr, classifyRetrieval, reportHeader, maskAccountNumbers, evaluateGates, proposeOutcome, OBSERVE_NOTICE,
  type ObserveReportInput,
} from '@/lib/ingest/ibkrObserve';
import { planIbkrReportReadOnly } from '@/lib/ingest/ibkrImport';
import { confirmIngest } from '@/lib/ingest/commit';
import { dataFingerprint } from '@/lib/ingest/ledgerProjection';

const U = '00000000-0000-0000-0000-0000000000a1';
const CASH = '00000000-0000-0000-0000-0000000000c1';
let db: FakeDb;

function seed(trdDeposit = 167.44) {
  db = new FakeDb();
  db.nowMs = NOW.getTime();
  db.t.portfolios.push(
    { id: PISA, user_id: U, name: 'IBKR ISA STK (synthetic)', import_name: 'IBKR ISA STK', base_currency: 'GBP', ingest_baseline: '2026-02-28', broker_account_ref: `IBKR:${ISA_NO}` },
    { id: PTRD, user_id: U, name: 'IBKR TRD STK (synthetic)', import_name: 'IBKR TRD STK', base_currency: 'GBP', ingest_baseline: '2026-02-28', broker_account_ref: `IBKR:${TRD_NO}` });
  db.t.assets.push(
    { id: CASH, ticker: 'CASH.GBP', name: 'Cash', currency: 'GBP', status: 'active', resolved_ticker: null, logo_url: null },
    { id: ACME, ticker: 'ACME', name: 'Acme', currency: 'USD', status: 'active', resolved_ticker: null, logo_url: null },
    { id: POLB, ticker: 'POLB.L', name: 'Poolbeg', currency: 'GBP', status: 'active', resolved_ticker: null, logo_url: null });
  const tx = (portfolio_id: string, asset_id: string, type: string, date: string, quantity: number, cash_value: number) => ({
    id: randomUUID(), user_id: U, portfolio_id, asset_id, type, date: `${date}T00:00:00+00:00`, created_at: `${date}T09:00:00+00:00`,
    quantity, price: type === 'DEP' ? 1 : 0, fee: 0, cash_value, cash_ccy: 'GBP', settle_value: null, settle_ccy: null, cash_fx_to_portfolio: null,
    split_factor: null, notes: null, source_key: null });
  db.t.transactions.push(
    tx(PTRD, CASH, 'DEP', '2026-02-01', trdDeposit, trdDeposit),
    tx(PISA, CASH, 'DEP', '2026-02-01', 500, 500),
    tx(PISA, POLB, 'BUY', '2026-01-15', 1000, 0));
}
beforeEach(() => seed());

const SCOPE = { ownerUserId: U, portfolios: [{ id: PISA, importName: 'IBKR ISA STK' }, { id: PTRD, importName: 'IBKR TRD STK' }] };
const START = {
  date: ANCHOR_DATE, source: 'synthetic start',
  balances: { 'IBKR ISA STK': { GBP: '500' }, 'IBKR TRD STK': { GBP: '10', USD: '200' } },
  acceptedResiduals: { reconciliationDate: '2026-03-30', residuals: { 'IBKR ISA STK': { GBP: '0' }, 'IBKR TRD STK': { GBP: '0.000001' } } },
};
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const file = (bytes: Uint8Array): ObserveReportInput => ({ bytes, sha256: sha(bytes), source: 'file', fileName: 'synthetic.csv' });

const run = (over: Record<string, unknown> = {}) => observeIbkr({
  supabase: db.client(), scope: SCOPE, now: NOW, attemptId: 'attempt-1', start: START, approved: NO_ITEMS,
  v2: file(v2Report()), control: file(controlBytes(CONTROL_ACCOUNTS(), { date: D })), ...over,
} as Parameters<typeof observeIbkr>[0]);

async function commitInMemory() {
  const p: any = await planIbkrReportReadOnly({ supabase: db.client(), userId: U, now: NOW, bytes: v2Report() });
  // Step 5: an automated run commits only with the automation guard, so the rows are put in place by a manual import.
  return confirmIngest({ supabase: db.client(), userId: U, runId: randomUUID(), approvedFingerprint: p.plan.fingerprint, origin: 'manual', broker: 'IBKR',
    coverage: { from: p.period.from, to: p.period.to, completeThrough: p.period.to }, coverageSource: 'report_metadata',
    portfolioIds: p.portfolios.map((x: any) => x.id), rows: p.rows, report: { sha256: 'a'.repeat(64), filename: 't', path: 'mem' }, now: () => NOW.getTime() });
}
const failedGates = (r: { gates: { name: string; result: string }[] }) => r.gates.filter((g) => g.result === 'fail').map((g) => g.name);

describe('observe run: success', () => {
  it('proposes the import, records everything, and writes nothing at all', async () => {
    const before = db.snapshot();
    const r = await run();
    expect(r.proposedOutcome).toMatchObject({ code: 'would_import', newRows: 3 });
    expect(failedGates(r)).toEqual([]);
    expect(r.gates.find((g) => g.name === 'automation_not_paused')!.result).toBe('pass');
    expect(r.pause).toMatchObject({ paused: false, pauseId: null });
    expect(r.newItems).toEqual([]);
    // Clearly not an import, not binding.
    expect(r).toMatchObject({ mode: 'observe', binding: false, imported: 0, importRunId: null, notice: OBSERVE_NOTICE });
    expect(r.notice).toMatch(/nothing was imported/);
    expect(r.notice).toMatch(/not a binding reconciliation/);
    // Zero database changes: no write, no function call, nothing different.
    expect(db.writes).toEqual([]);
    expect(db.rpcCalls).toEqual([]);
    expect(db.snapshot()).toBe(before);
    expect(r.dataFingerprint).toMatchObject({ unchanged: true, transactions: 3 });
    expect(r.dataFingerprint.before).toBe(r.dataFingerprint.after);
    // Date, fingerprints, residuals.
    expect(r.reconciliationDate).toBe(D);
    expect(r.start).toEqual({ date: ANCHOR_DATE, source: 'synthetic start' });
    expect(r.reports.v2).toMatchObject({ sha256: sha(v2Report()), queryName: 'HoldingsHub Export v2', to: D, retrieval: 'replayed_file' });
    expect(r.reports.control).toMatchObject({ queryName: 'HoldingsHub Control', from: D, to: D, retrieval: 'replayed_file' });
    expect(r.plan).toMatchObject({ status: 'ready', newRows: 3, holds: [], hardStops: [], existingReview: 0 });
    expect(r.residuals).toEqual([
      expect.objectContaining({ portfolio: 'IBKR ISA STK', currency: 'GBP', residual: '0', holdingsHubPenny: '510.00',
        sinceAccepted: { reconciliationDate: '2026-03-30', residual: '0', change: '0' }, sincePreviousObserve: null }),
      expect.objectContaining({ portfolio: 'IBKR TRD STK', currency: 'GBP', residual: '0',
        sinceAccepted: { reconciliationDate: '2026-03-30', residual: '0.000001', change: '-0.000001' } }),
    ].sort((a: any, b: any) => (r.residuals.findIndex((x) => x.portfolio === a.portfolio) - r.residuals.findIndex((x) => x.portfolio === b.portfolio))));
    expect(r.reconciliation!.status).toBe('ok');
  });
  it('after the rows exist, proposes "nothing new" and reports the residual change since the previous observe run', async () => {
    await commitInMemory();
    const r = await run({ previous: { attemptId: 'prev', finishedAtUtc: '2026-04-01T14:00:00Z', reconciliationDate: D, residuals: { 'IBKR TRD STK': { GBP: '-0.0000005' } } } });
    expect(r.proposedOutcome.code).toBe('would_record_nothing_new');
    expect(r.plan).toMatchObject({ newRows: 0, counts: expect.objectContaining({ already_imported: 3 }) });
    const trd = r.residuals.find((x) => x.portfolio === 'IBKR TRD STK')!;
    expect(trd.sincePreviousObserve).toMatchObject({ attemptId: 'prev', residual: '-0.0000005', change: '0.0000005' });
    expect(trd.sincePreviousObserve!.note).toMatch(/not a binding reconciliation/);
  });
  it('never contains a full account number, even in a file name', async () => {
    const r = await run({ v2: { ...file(v2Report()), fileName: `${ISA_NO}_${TRD_NO}.csv` } });
    expect(r.reports.v2.fileName).toBe(`U…${ISA_NO.slice(-3)}_U…${TRD_NO.slice(-3)}.csv`);
    const text = JSON.stringify(r);
    expect(text).not.toContain(ISA_NO);
    expect(text).not.toContain(TRD_NO);
  });
});

describe('observe run: deliberately unsuccessful', () => {
  it('scope: an extra IBKR-linked portfolio of the owner stops before anything is reconciled', async () => {
    db.t.portfolios.push({ id: '00000000-0000-0000-0000-0000000000b9', user_id: U, name: 'Other', import_name: 'IBKR OTHER', base_currency: 'GBP', ingest_baseline: null, broker_account_ref: 'IBKR:U7654321' });
    const r = await run();
    expect(r.proposedOutcome).toMatchObject({ code: 'would_stop', reasons: ['scope'] });
    expect(r.scope.ok).toBe(false);
    expect(r.scope.detail).toMatch(/IBKR OTHER/);
    expect(r.reconciliation).toBeNull();
    expect(db.writes).toEqual([]);
  });
  it('scope: a configured portfolio that is not the owner\'s, or with another import name, stops', async () => {
    expect((await run({ scope: { ...SCOPE, ownerUserId: '00000000-0000-0000-0000-0000000000ff' } })).proposedOutcome).toMatchObject({ code: 'would_stop', reasons: ['scope'] });
    const renamed = await run({ scope: { ...SCOPE, portfolios: [SCOPE.portfolios[0], { id: PTRD, importName: 'IBKR TRADING' }] } });
    expect(renamed.proposedOutcome).toMatchObject({ code: 'would_stop', reasons: ['scope'] });
    expect(renamed.scope.detail).toMatch(/import name differs/);
    expect((await run({ scope: { ...SCOPE, portfolios: [SCOPE.portfolios[0]] } })).proposedOutcome.code).toBe('would_stop');
  });
  it('a held import run of these portfolios stops', async () => {
    db.t.import_runs.push({ id: randomUUID(), user_id: U, status: 'held', portfolio_ids: [PTRD] });
    const r = await run();
    expect(r.proposedOutcome.code).toBe('would_stop');
    expect(failedGates(r)).toEqual(['no_held_run']);
  });
  it('a HoldingsHub difference is a reconciliation mismatch', async () => {
    seed(167.43);
    const r = await run();
    expect(r.proposedOutcome).toMatchObject({ code: 'would_stop', reasons: ['reconciliation_mismatch'] });
    expect(r.reconciliation!.issues.map((i) => i.code)).toEqual(['part2_base_cash']);
    expect(r.residuals.find((x) => x.portfolio === 'IBKR TRD STK')!.residual).toBe('-0.01');
  });
  it('reports not generated on the same, current IBKR day are not aligned', async () => {
    const r = await run({ control: file(controlBytes(CONTROL_ACCOUNTS(), { date: D, generated: '2026-03-31;20:00:00' })) });
    expect(r.proposedOutcome).toMatchObject({ code: 'would_stop', reasons: ['reports_not_aligned'] });
    expect(r.reconciliation!.issues.map((i) => i.code)).toEqual(expect.arrayContaining(['generated_different_days', 'control_not_today', 'control_day_not_complete']));
  });
  it('a control report generated in the future is refused', async () => {
    const r = await run({ control: file(controlBytes(CONTROL_ACCOUNTS(), { date: D, generated: '2026-04-01;12:00:00' })) });
    expect(r.proposedOutcome.code).toBe('would_stop');
    expect(r.reconciliation!.issues.map((i) => i.code)).toContain('generated_in_future');
  });
  it('an incomplete (truncated) v2 report is refused before planning', async () => {
    const v2 = v2Report();
    const cut = v2.subarray(0, v2.length - 40);
    const r = await run({ v2: file(cut) });
    expect(r.proposedOutcome.code).toBe('would_stop');
    expect(failedGates(r)).toEqual(['reports_prepared']);
    expect(r.stop!.code).toMatch(/^IBKR\./);
  });
  it('a control report listing other accounts is an account identity failure', async () => {
    const accts = CONTROL_ACCOUNTS();
    accts[1] = { ...accts[1], account: 'U7654321' };
    const r = await run({ control: file(controlBytes(accts, { date: D })) });
    expect(r.proposedOutcome).toMatchObject({ code: 'would_stop', reasons: ['reconciliation_invalid'] });
    expect(r.reconciliation!.issues.map((i) => i.code)).toContain('control_accounts');
  });
  it('a new reconciling item alone proposes a PAUSE, never an import', async () => {
    const approved = { ...NO_ITEMS, fxQuantity: [{ portfolio: 'IBKR TRD STK', currency: 'USD', discrepancy: '0.009', recordedFor: D, approved: 'test' }] };
    const r = await run({ approved, control: file(controlBytes(MATERIAL_FX_ACCOUNTS(), { date: D })) });
    expect(r.proposedOutcome).toMatchObject({ code: 'would_pause', reasons: ['new_reconciling_item'] });
    expect(r.fxQuantity).toEqual([expect.objectContaining({ portfolio: 'IBKR TRD STK', currency: 'USD', discrepancy: '0.01', previous: '0.009', material: true, changed: true })]);
    // The same change under half a penny in base is recorded and does not pause (standard of 2026-12-23).
    const small = await run({ approved: { ...NO_ITEMS, fxQuantity: [{ ...approved.fxQuantity[0], discrepancy: '0.000001' }] } });
    expect(small.proposedOutcome.code).toBe('would_import');
    expect(small.fxQuantity).toEqual([expect.objectContaining({ discrepancy: '0', previous: '0.000001', material: false, changed: true })]);
    expect(small.newItems).toEqual([]);
  });
  it('a report that needs new assets stops', async () => {
    db.t.assets = db.t.assets.filter((a) => a.id !== ACME);
    const r = await run();
    expect(r.proposedOutcome).toMatchObject({ code: 'would_stop', reasons: ['needs_assets'] });
  });
  it('a change to HoldingsHub data during the attempt stops it, even when everything else passes', async () => {
    // Step 5: the fingerprint is the database function ledger_fingerprint; the data changes right after the first one.
    const base = db.client();
    let n = 0;
    const racing = { ...base, rpc: async (name: string, a: unknown) => {
      const res = await base.rpc(name, a);
      if (name === 'ledger_fingerprint' && ++n === 1) db.t.transactions[0] = { ...db.t.transactions[0], notes: 'edited elsewhere' };
      return res;
    } };
    const r = await run({ supabase: racing });
    expect(r.dataFingerprint.unchanged).toBe(false);
    expect(r.proposedOutcome).toMatchObject({ code: 'would_stop', reasons: ['data_unchanged_during_attempt'] });
  });
  it('a failure after the projection passed (the second fingerprint) is still a stop', async () => {
    const base = db.client();
    let n = 0;
    const failing = { ...base, rpc: async (name: string, a: unknown) => (name === 'ledger_fingerprint' && ++n === 2
      ? { data: null, error: { message: 'down' } } : base.rpc(name, a)) };
    const r = await run({ supabase: failing });
    expect(r.reconciliation!.status).toBe('ok'); // the projection itself passed
    expect(r.proposedOutcome).toMatchObject({ code: 'would_stop', reasons: ['attempt_error'] });
  });
  it('a portfolio re-linked between the scope check and planning is caught (planned set differs from the configured set)', async () => {
    const base = db.client();
    let n = 0;
    const PX = '00000000-0000-0000-0000-0000000000b8';
    const racing = { ...base, from: (t: string) => {
      if (t === 'portfolios' && ++n === 2) {
        const trd = db.t.portfolios.find((p) => p.id === PTRD)!;
        trd.broker_account_ref = null; trd.import_name = 'OLD TRD';
        db.t.portfolios.push({ id: PX, user_id: U, name: 'New TRD', import_name: 'IBKR TRD STK', base_currency: 'GBP', ingest_baseline: '2026-02-28', broker_account_ref: `IBKR:${TRD_NO}` });
      }
      return base.from(t);
    } };
    const r = await run({ supabase: racing });
    expect(r.scope).toMatchObject({ ok: false, detail: 'the planned portfolios are not exactly the configured portfolios' });
    expect(r.proposedOutcome.code).toBe('would_stop');
    expect((r.proposedOutcome as { reasons: string[] }).reasons).toContain('scope');
  });
  it('a database read failure is a stop (attempt_error), never a pass', async () => {
    const base = db.client();
    const broken = { ...base, from: (t: string) => (t === 'import_runs'
      ? new Proxy({}, { get: (_o, k) => (k === 'then' ? (res: any) => res({ data: null, error: { message: 'down' } }) : () => broken.from(t)) })
      : base.from(t)) };
    const r = await run({ supabase: broken });
    expect(r.proposedOutcome).toMatchObject({ code: 'would_stop', reasons: ['attempt_error'] });
    expect(r.stop!.code).toBe('attempt_error');
  });
  it('a starting point without balances for a configured portfolio stops', async () => {
    const r = await run({ start: { ...START, balances: { 'IBKR ISA STK': { GBP: '500' } } } });
    expect(r.proposedOutcome).toMatchObject({ code: 'would_stop', reasons: ['attempt_error'] });
  });
});

describe('retrieval classification (amended clock check)', () => {
  const fetched = (o: Partial<ObserveReportInput>): ObserveReportInput => ({ bytes: new Uint8Array(), sha256: 'x', source: 'fetched', requestedUtc: '2026-12-18T15:16:06Z', receivedUtc: '2026-12-18T15:16:09Z', alreadyStored: false, ...o });
  it('fresh only when generated during the request and not stored before', () => {
    expect(classifyRetrieval(fetched({}), '2026-12-18T15:16:06.000Z')).toMatchObject({ retrieval: 'fresh', gapSeconds: 3 });
  });
  it('re-served when the same report was already stored, or generated before the request', () => {
    expect(classifyRetrieval(fetched({ alreadyStored: true }), '2026-12-18T15:16:06.000Z').retrieval).toBe('re_served');
    expect(classifyRetrieval(fetched({ requestedUtc: '2026-12-18T15:32:33Z', receivedUtc: '2026-12-18T15:32:35Z' }), '2026-12-18T15:16:06.000Z'))
      .toMatchObject({ retrieval: 're_served', gapSeconds: 989 });
  });
  it('never fresh when anything is missing or inconsistent; a replayed file is never retrieval evidence', () => {
    expect(classifyRetrieval(fetched({}), '2026-12-18T15:16:10.000Z').retrieval).toBe('unknown'); // after receipt
    expect(classifyRetrieval(fetched({ alreadyStored: null }), '2026-12-18T15:16:06.000Z').retrieval).toBe('unknown');
    expect(classifyRetrieval(fetched({ requestedUtc: null }), '2026-12-18T15:16:06.000Z').retrieval).toBe('unknown');
    expect(classifyRetrieval(fetched({}), null).retrieval).toBe('unknown');
    expect(classifyRetrieval({ ...fetched({}), source: 'file' }, '2026-12-18T15:16:06.000Z').retrieval).toBe('replayed_file');
  });
  it('the record classifies a fetched report and the generation-to-receipt gap', async () => {
    const v2 = v2Report(undefined, '2026-03-01', D, '2026-04-01;10:59:58'); // 14:59:58 UTC
    const r = await run({ v2: { bytes: v2, sha256: sha(v2), source: 'fetched', requestedUtc: '2026-04-01T14:59:57Z', receivedUtc: '2026-04-01T15:00:00Z', alreadyStored: false } });
    expect(r.reports.v2).toMatchObject({ retrieval: 'fresh', generatedAtUtc: '2026-04-01T14:59:58.000Z', generationToReceiptSeconds: 2 });
  });
});

describe('helpers', () => {
  it('reads the BOF header of v2 and control reports', () => {
    expect(reportHeader(controlBytes(CONTROL_ACCOUNTS(), { date: D }))).toMatchObject({ queryName: 'HoldingsHub Control', from: D, to: D });
    expect(reportHeader(Buffer.from('Date,Type\n'))).toBeNull();
  });
  it('masks account numbers everywhere in a record', () => {
    expect(maskAccountNumbers({ a: 'U1234567 and U7654321', b: ['xU12', 'U1234567_report.csv', 'XU1234567', 'U123456789'] }))
      .toEqual({ a: 'U…567 and U…321', b: ['xU12', 'U…567_report.csv', 'XU1234567', 'U…789'] });
  });
  it('a security transfer among the new rows fails its gate; only a lone new item pauses', () => {
    const recon: any = { status: 'ok', plan: { status: 'ready', counts: { new: 1 }, newRows: 1, holds: [], hardStops: [], existingReview: 0, newRowTypes: { TIN: 1 } },
      selfCheck: { ok: true, differences: [] }, reconciliation: { status: 'ok', issues: [], date: D } };
    const gates = evaluateGates({ scopeOk: true, scopeDetail: '', heldRuns: 0, recon, fingerprintUnchanged: true });
    expect(gates.filter((g) => g.result === 'fail').map((g) => g.name)).toEqual(['no_security_transfers']);
    expect(proposeOutcome(gates, recon)).toMatchObject({ code: 'would_stop', reasons: ['no_security_transfers'] });
    const item = { ...recon, plan: { ...recon.plan, newRowTypes: {} }, reconciliation: { status: 'new_item', issues: [{ code: 'new_reconciling_item' }], date: D } };
    const g2 = evaluateGates({ scopeOk: true, scopeDetail: '', heldRuns: 0, recon: item, fingerprintUnchanged: true });
    expect(proposeOutcome(g2, item).code).toBe('would_pause');
    const g3 = evaluateGates({ scopeOk: true, scopeDetail: '', heldRuns: 1, recon: item, fingerprintUnchanged: true });
    expect(proposeOutcome(g3, item)).toMatchObject({ code: 'would_stop', reasons: ['no_held_run', 'new_reconciling_item'] });
  });
  it('the data fingerprint covers transactions and their transfers, in any read order', async () => {
    // Step 5: computed by the database function ledger_fingerprint (emulated by the fake; the real one is checked in tests/db).
    const a = await dataFingerprint(db.client(), U, [PISA, PTRD]);
    db.t.transactions.reverse();
    expect((await dataFingerprint(db.client(), U, [PTRD, PISA])).sha256).toBe(a.sha256);
    db.t.transfers.push({ id: randomUUID(), status: 'matched', out_transaction_id: db.t.transactions[0].id, in_transaction_id: null });
    const b = await dataFingerprint(db.client(), U, [PISA, PTRD]);
    expect(b).toMatchObject({ transfers: 1 });
    expect(b.sha256).not.toBe(a.sha256);
    db.t.transfers.push({ id: randomUUID(), status: 'matched', out_transaction_id: 'elsewhere', in_transaction_id: null });
    expect((await dataFingerprint(db.client(), U, [PISA, PTRD])).sha256).toBe(b.sha256); // unrelated transfer ignored
  });
});

describe('Step 4: pause state, items needing approval and app approvals', () => {
  // A material FX Balances quantity discrepancy (0.01 USD, effect -0.008 GBP) whose approved value (0.009) has changed.
  const CHANGED_FX = { ...NO_ITEMS, fxQuantity: [{ portfolio: 'IBKR TRD STK', currency: 'USD', discrepancy: '0.009', recordedFor: D, approved: 'test' }] };
  const MATERIAL = file(controlBytes(MATERIAL_FX_ACCOUNTS(), { date: D }));
  const pauseRow = (over: Record<string, unknown> = {}) => ({ id: '00000000-0000-0000-0000-0000000d0001', user_id: U, broker: 'IBKR', kind: 'pause', actor: 'owner',
    follows: null, run_id: null, reason_code: 'manual', note: null, details: {}, created_at: '2026-04-01T10:00:00Z', ...over });

  it('a recorded pause fails the pause gate (read-only), and the attempt would not import', async () => {
    db.t.automation_decisions.push(pauseRow());
    const before = db.snapshot();
    const r = await run();
    expect(r.gates.find((g) => g.name === 'automation_not_paused')!.result).toBe('fail');
    expect(r.pause).toMatchObject({ paused: true, pauseId: '00000000-0000-0000-0000-0000000d0001', reasonCode: 'manual' });
    expect(r.proposedOutcome).toMatchObject({ code: 'would_stop', reasons: ['automation_not_paused'] });
    expect(r.reconciliation!.status).toBe('ok'); // still reconciles while paused
    expect(db.snapshot()).toBe(before);
  });
  it('a pause followed by a resume is no longer in force', async () => {
    db.t.automation_decisions.push(pauseRow(), pauseRow({ id: '00000000-0000-0000-0000-0000000d0002', kind: 'resume', follows: '00000000-0000-0000-0000-0000000d0001', reason_code: 'checked', note: 'n' }));
    const r = await run();
    expect(r.pause).toMatchObject({ paused: false, headId: '00000000-0000-0000-0000-0000000d0002' });
    expect(r.proposedOutcome.code).toBe('would_import');
  });
  it('lists the exact item needing approval with its fingerprint; evaluating exactly that approval passes', async () => {
    const r = await run({ approved: CHANGED_FX, control: MATERIAL });
    expect(r.proposedOutcome.code).toBe('would_pause');
    expect(r.newItems).toEqual([expect.objectContaining({ kind: 'fx_quantity', portfolio: 'IBKR TRD STK', currency: 'USD', discrepancy: '0.01', previous: '0.009', reconciliationDate: D })]);
    expect(r.newItems[0].fingerprint).toMatch(/^[0-9a-f]{64}$/);
    const ok = await run({ approved: CHANGED_FX, control: MATERIAL, evaluateApprovals: r.newItems });
    expect(ok.reconciliation!.status).toBe('ok');
    expect(ok.newItems).toEqual([]);
    expect(ok.proposedOutcome.code).toBe('would_import');
    expect(ok.appApprovals).toEqual({ stored: 0, evaluated: 1 });
    // A different value is not covered.
    const wrong = await run({ approved: CHANGED_FX, control: MATERIAL, evaluateApprovals: [{ ...r.newItems[0], discrepancy: '0.0100001' }] });
    expect(wrong.reconciliation!.status).toBe('new_item');
  });
  it('approvals stored with a resume are used by later attempts', async () => {
    const r = await run({ approved: CHANGED_FX, control: MATERIAL });
    db.t.automation_decisions.push(pauseRow({ reason_code: 'new_reconciling_item', actor: 'job' }),
      pauseRow({ id: '00000000-0000-0000-0000-0000000d0002', kind: 'resume', follows: '00000000-0000-0000-0000-0000000d0001', reason_code: 'approved_items', note: 'n',
        details: { approvedItems: r.newItems } }));
    const later = await run({ approved: CHANGED_FX, control: MATERIAL });
    expect(later.appApprovals.stored).toBe(1);
    expect(later.reconciliation!.status).toBe('ok');
    expect(later.proposedOutcome.code).toBe('would_import');
  });
  it('a malformed stored approval stops the attempt (never ignored)', async () => {
    db.t.automation_decisions.push(pauseRow(), pauseRow({ id: '00000000-0000-0000-0000-0000000d0002', kind: 'resume', follows: '00000000-0000-0000-0000-0000000d0001',
      reason_code: 'approved_items', note: 'n', details: { approvedItems: [{ kind: 'fx_quantity', portfolio: 'IBKR TRD STK' }] } }));
    const r = await run();
    expect(r.proposedOutcome).toMatchObject({ code: 'would_stop', reasons: ['attempt_error'] });
    expect(r.stop!.message).toMatch(/approval is not valid/);
  });
});
