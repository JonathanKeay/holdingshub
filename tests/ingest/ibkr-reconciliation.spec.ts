// Projected and binding IBKR reconciliation through the unchanged accounting
// engine — broker ingestion step 4, Step 2. Synthetic reports, in-memory fake
// database; no real database, report or network.
// docs/BROKER-INGESTION-DESIGN.md §17 steps 7 and 9.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { FakeDb } from './fakeSupabase';
import { ISA_NO, TRD_NO, fx } from './ibkrFixtures';
import { controlBytes, v2Report, V2_ROWS, CONTROL_ACCOUNTS, ANCHOR, NO_ITEMS, D, NOW, PISA, PTRD, ACME, POLB } from './ibkrControlFixtures';

vi.mock('yahoo-finance2', () => ({ default: { quoteSummary: async () => { throw new Error('offline in tests'); } } }));
vi.mock('@/lib/logo', () => ({ fetchCompanyWeburlFromFinnhub: async () => null }));
vi.mock('@/lib/newAssetDomainEnrichment', () => ({ enrichNewAssetDomain: async () => undefined }));

import { projectedIbkrReconciliation, bindingIbkrReconciliation } from '@/lib/ingest/ibkrReconciliation';
import { planIbkrReportReadOnly } from '@/lib/ingest/ibkrImport';
import { confirmIngest } from '@/lib/ingest/commit';
import {
  loadLedgerSnapshot, snapshotClient, figuresFromSnapshot, liveEngineFigures, compareFigures, projectFigures, projectedRows, exactCash,
} from '@/lib/ingest/ledgerProjection';
import { getPortfoliosWithHoldingsAndCash } from '@/lib/queries';

const U = '00000000-0000-0000-0000-0000000000a1';
const CASH = '00000000-0000-0000-0000-0000000000c1';
let db: FakeDb;

/** Seeds HoldingsHub so that, after the report's new rows, it equals the control figures (TRD 70, ISA 510; ACME 10, POLB 1000). */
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

const req = (over: Record<string, unknown> = {}) => ({
  supabase: db.client(), userId: U, now: NOW, v2Bytes: v2Report(), controlBytes: controlBytes(CONTROL_ACCOUNTS(), { date: D }), anchor: ANCHOR(), approved: NO_ITEMS, ...over,
});
async function commit(v2 = v2Report()) {
  const p: any = await planIbkrReportReadOnly({ supabase: db.client(), userId: U, now: NOW, bytes: v2 });
  // Step 5: the reconciliation functions do not depend on the run's origin; a manual run needs no automation guard.
  return confirmIngest({ supabase: db.client(), userId: U, runId: randomUUID(), approvedFingerprint: p.plan.fingerprint, origin: 'manual', broker: 'IBKR',
    coverage: { from: p.period.from, to: p.period.to, completeThrough: p.period.to }, coverageSource: 'report_metadata',
    portfolioIds: p.portfolios.map((x: any) => x.id), rows: p.rows, report: { sha256: 'a'.repeat(64), filename: 't', path: 'mem' }, now: () => NOW.getTime() });
}

describe('projected reconciliation (before any write)', () => {
  it('projects the planned rows through the engine, reconciles, and writes nothing', async () => {
    const before = db.snapshot();
    const out = await projectedIbkrReconciliation(req());
    expect(out.status).toBe('ok');
    expect(out.reconciliation!.issues).toEqual([]);
    expect(out.plan).toMatchObject({ status: 'ready', newRows: 3 }); // ISA dividend; TRD dividend and buy (conversions are excluded by the adapter)
    expect(out.selfCheck).toEqual({ ok: true, differences: [] });
    expect(out.figures![PTRD].engineCash).toEqual([{ currency: 'GBP', balance: 70 }]);
    expect(out.figures![PTRD].holdings).toEqual([{ ticker: 'ACME', assetId: ACME, currency: 'USD', quantity: '10' }]);
    expect(db.writes).toEqual([]);
    expect(db.rpcCalls).toEqual([]);
    expect(db.snapshot()).toBe(before);
    // The live (unprojected) figures would not reconcile: the projection is what passed.
    expect((await liveEngineFigures(db.client(), [PTRD], D))[PTRD].engineCash).toEqual([{ currency: 'GBP', balance: 167.44 }]);
  });
  it('then binding after the commit equals the projection exactly', async () => {
    const projected = await projectedIbkrReconciliation(req());
    const outcome = await commit();
    expect(outcome.status).toBe('complete');
    const binding = await bindingIbkrReconciliation({ ...req(), projected: projected.figures });
    expect(binding.status).toBe('ok');
    expect(binding.bindingEqualsProjection).toEqual({ ok: true, differences: [] });
    expect(binding.plan).toMatchObject({ newRows: 0, counts: expect.objectContaining({ already_imported: 3 }) });
  });
  it('a commit that stored something else is caught twice: by the read-back (held) and by binding != projection', async () => {
    const projected = await projectedIbkrReconciliation(req());
    db.tamper = (r) => (r.type === 'DIV' && r.portfolio_id === PTRD ? { ...r, cash_value: r.cash_value + 0.01 } : r);
    expect((await commit()).status).toBe('held');
    const binding = await bindingIbkrReconciliation({ ...req(), projected: projected.figures });
    expect(binding.status).toBe('mismatch');
    expect(binding.bindingEqualsProjection!.ok).toBe(false);
    expect(binding.reconciliation!.issues.map((i) => i.code).sort()).toEqual(['binding_differs_from_projection', 'part2_base_cash']);
  });
  it('a deferred FXM day on or before D is itemised as a timing item at its exact amount', async () => {
    seed(166.94); // HoldingsHub lacks the deferred 0.5 FX gain
    const rows = V2_ROWS();
    rows.trd.ForexPL!.push(fx({ AccountAlias: 'SYNTH-TRD', ReportDate: D, DateTime: `${D};10:15:00`, ActivityDescription: 'STK: 10 ACME', Quantity: '-126', Proceeds: '100.8', Cost: '-100.3', 'RealizedP/L': '0.5', Code: 'C' }));
    const out = await projectedIbkrReconciliation(req({ v2Bytes: v2Report(rows) }));
    expect(out.plan).toMatchObject({ newRows: 3, deferred: 1 });
    expect(out.status).toBe('ok');
    const trd = out.reconciliation!.accounts.find((a) => a.portfolio === 'IBKR TRD STK')!;
    expect(trd.part2!.items).toEqual([expect.objectContaining({ kind: 'timing_deferred_fxm', amount: '-0.5', date: D })]);
  });
  it('detects a deliberate HoldingsHub difference (a missing old transaction)', async () => {
    seed(167.43);
    const out = await projectedIbkrReconciliation(req());
    expect(out.status).toBe('mismatch');
    expect(out.reconciliation!.issues.map((i) => i.code)).toEqual(['part2_base_cash']);
  });
  it('uses the approved IBKR items by default: on this synthetic data they are not explained, so it is a mismatch', async () => {
    const out = await projectedIbkrReconciliation({ ...req(), approved: undefined });
    // The approved TRD FX quantity value (0.000006021) differs from this data's 0, but its effect is under half a penny: recorded, not paused (2026-12-23).
    expect(out.reconciliation!.issues.map((i) => i.code).sort()).toEqual(['part2_base_cash']);
    expect(out.reconciliation!.accounts.find((a) => a.portfolio === 'IBKR TRD STK')!.fxQuantity).toEqual([expect.objectContaining({ previous: '0.000006021', changed: true, material: false })]);
  });
  it('stops, reconciling nothing, on an invalid control report or a v2 report that cannot be planned', async () => {
    const wrong = await projectedIbkrReconciliation(req({ controlBytes: Buffer.from('"BOF","x","HoldingsHub Export v2","5","2026-03-31","2026-03-31","2026-04-01;09:00:00","1","1"\n"EOF"') }));
    expect(wrong).toMatchObject({ status: 'stopped', stop: { code: 'IBKR.ControlWrongQuery' } });
    db.t.assets = db.t.assets.filter((a) => a.id !== ACME);
    const unknown = await projectedIbkrReconciliation(req());
    expect(unknown).toMatchObject({ status: 'stopped', stop: { code: 'needs_assets' } });
    expect(db.writes).toEqual([]);
  });
});

describe('ledger projection (broker-neutral)', () => {
  it('the engine on the in-memory snapshot equals the engine on the database exactly (self-check)', async () => {
    const s = await loadLedgerSnapshot(db.client(), [PISA, PTRD]);
    const mem = await figuresFromSnapshot(s, D);
    const live = await liveEngineFigures(db.client(), [PISA, PTRD], D);
    expect(compareFigures(mem, live)).toEqual([]);
    // Step 5: figures read back from the database (jsonb) have their keys reordered; values still compare exactly.
    const reorder = (v: any): any => (Array.isArray(v) ? v.map(reorder) : v && typeof v === 'object'
      ? Object.fromEntries(Object.keys(v).reverse().map((k) => [k, reorder(v[k])])) : v);
    expect(compareFigures(reorder(mem), live)).toEqual([]);
    const id = Object.keys(mem)[0];
    const changed = reorder(mem);
    changed[id].engineCash = changed[id].engineCash.map((c: any) => ({ ...c, balance: c.balance + 0.01 }));
    expect(compareFigures(changed, live)).toHaveLength(1);
    expect(mem[PISA].exactCash).toEqual({ GBP: '500' });
  });
  it('the self-check fails when the database changes between the snapshot and the live read', async () => {
    let calls = 0;
    const base = db.client();
    const racing = { ...base, from: (t: string) => { if (t === 'transactions' && ++calls === 2) db.t.transactions.push({ ...db.t.transactions[0], id: randomUUID(), cash_value: 1 }); return base.from(t); } };
    const p = await projectFigures(racing as any, [PISA, PTRD], D, [], NOW.getTime());
    expect(p.selfCheck.ok).toBe(false);
    expect(p.selfCheck.differences.join(' ')).toMatch(/cash/);
  });
  it('projected rows are exactly the commit\'s rows, dated as the database returns them', () => {
    const r = projectedRows([{ index: 0, portfolio_id: PTRD, asset_id: ACME, type: 'BUY', date: D, quantity: 1, price: 2, fee: 0, cash_value: -2, cash_ccy: 'GBP',
      settle_value: 2, settle_ccy: 'USD', cash_fx_to_portfolio: 1, split_factor: null, notes: 'n', source_key: 'id:IBKR:x' } as any], Date.parse('2026-04-01T15:00:00Z'));
    expect(r).toEqual([expect.objectContaining({ id: 'projected-000000', date: `${D}T00:00:00+00:00`, created_at: '2026-04-01T15:00:00.000+00:00', cash_value: -2, source_key: 'id:IBKR:x' })]);
  });
  it('the in-memory client refuses every write and any table outside the snapshot', async () => {
    const s = await loadLedgerSnapshot(db.client(), [PISA]);
    const c: any = snapshotClient(s);
    expect(() => c.from('transactions').insert({})).toThrow(/not allowed/);
    expect(() => c.rpc('ingest_commit', {})).toThrow(/not allowed/);
    expect(() => c.from('import_runs')).toThrow(/not part of the snapshot/);
  });
  it('the unrounded cash is the exact sum of the engine\'s per-row rule, and rounds to the engine\'s figure', async () => {
    const rows = [0.1, 0.2, 0.3].map((v, i) => ({ id: `t${i}`, portfolio_id: PTRD, asset_id: ACME, type: 'OTR', date: `${D}T00:00:00+00:00`, cash_value: v, cash_ccy: 'GBP' }));
    const assets = [{ id: ACME, ticker: 'ACME', currency: 'USD', status: 'active' }];
    expect(exactCash(rows, assets, PTRD, D)).toEqual({ GBP: '0.6' }); // float addition would give 0.6000000000000001
    expect(exactCash(rows, assets, PTRD, '2026-03-30')).toEqual({});
    const engine = await getPortfoliosWithHoldingsAndCash(snapshotClient({ portfolioIds: [PTRD], portfolios: [{ id: PTRD, name: 'x', base_currency: 'GBP' }], assets, transactions: rows, transfers: [] }), { asOf: D });
    expect(engine[0].cash_balances).toEqual([{ currency: 'GBP', balance: 0.6 }]);
  });
});
