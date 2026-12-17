// Native IBKR import — batch 2c (synthetic data, in-memory fake database,
// temporary report store; no real database, report or network).
// docs/BROKER-INGESTION-DESIGN.md §3–§9, §16.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, chmod } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FakeDb } from './fakeSupabase';
import { ISA, TRD, twoAccounts, bytes, accountSet, trade, cash, fx, xfer, type Rows } from './ibkrFixtures';

const transferMock = vi.hoisted(() => ({ db: null as any, calls: 0 }));
vi.mock('@/lib/transferImportIntegration', async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    processImportedTransfers: async (_sb: unknown, rows: { id: string; type: string }[]) => {
      transferMock.calls++;
      for (const r of rows) {
        transferMock.db.t.transfers.push({ id: `tr-${r.id}`, in_transaction_id: r.type === 'TIN' ? r.id : null, out_transaction_id: r.type === 'TOT' ? r.id : null });
      }
      return { created: [], suggestions: {}, errors: [] };
    },
  };
});
const network = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock('yahoo-finance2', () => ({
  default: { quoteSummary: async () => { network.calls.push('yahoo'); throw new Error('offline in tests'); } },
}));
vi.mock('@/lib/logo', () => ({ fetchCompanyWeburlFromFinnhub: async () => { network.calls.push('finnhub'); return null; } }));
vi.mock('@/lib/newAssetDomainEnrichment', () => ({ enrichNewAssetDomain: async () => undefined }));

import {
  previewIbkrImport, confirmIbkrImport, acknowledgeIbkrReviewItems, createIbkrAssets, dryRunIbkrImport,
  ibkrRowsAsCsv, type IbkrPreview,
} from '@/lib/ingest/ibkrImport';
import { storeReport } from '@/lib/ingest/reportStore';
import { importPositions } from '@/lib/ingest/commit';
import { parseIbkrFlexReport } from '@/lib/ingest/adapters/ibkr';

// ------------------------------------------------------------ fixtures

const U = '00000000-0000-0000-0000-0000000000a1';
const PISA = '00000000-0000-0000-0000-0000000000b1';
const PTRD = '00000000-0000-0000-0000-0000000000b2';
const POTHER = '00000000-0000-0000-0000-0000000000b3';
const CASH = '00000000-0000-0000-0000-0000000000c1';
const ACME = '00000000-0000-0000-0000-0000000000c2';
const PERIOD = { from: '2026-03-01', to: '2026-03-31' };
const TODAY = '2026-04-02';

let db: FakeDb;
let root: string;
const store = () => ({ root });

beforeEach(async () => {
  db = new FakeDb();
  transferMock.db = db;
  transferMock.calls = 0;
  network.calls = [];
  root = await mkdtemp(path.join(os.tmpdir(), 'b2c-store-'));
  await chmod(root, 0o700);
  db.t.portfolios.push(
    { id: PISA, user_id: U, name: 'IBKR ISA STK (synthetic)', import_name: 'IBKR ISA STK', base_currency: 'GBP', ingest_baseline: '2026-02-28', broker_account_ref: `IBKR:${ISA}` },
    { id: PTRD, user_id: U, name: 'IBKR TRD STK (synthetic)', import_name: 'IBKR TRD STK', base_currency: 'GBP', ingest_baseline: '2026-02-28', broker_account_ref: `IBKR:${TRD}` },
    { id: POTHER, user_id: U, name: 'Other', import_name: null, base_currency: 'GBP', ingest_baseline: null, broker_account_ref: null });
  db.t.assets.push(
    { id: CASH, ticker: 'CASH.GBP', currency: 'GBP', status: 'active', resolved_ticker: null },
    { id: ACME, ticker: 'ACME', currency: 'USD', status: 'active', resolved_ticker: null });
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const ISA_ROWS: Rows = {
  Trades: [trade(), trade({ TradeID: '1003', AssetClass: 'CASH', Symbol: 'GBP.USD' })],
  ForexPL: [fx(), fx({ 'RealizedP/L': '0.2' })],
  CashTxn: [cash()],
};
const TRD_ROWS: Rows = {
  CashTxn: [cash({ AccountAlias: TRD, Type: 'Broker Interest Received', Symbol: '', Amount: '1.5', CurrencyPrimary: 'GBP', FXRateToBase: '1' })],
  ForexPL: [fx({ AccountAlias: TRD, 'RealizedP/L': '-0.4' })],
};
const report = (isa: Rows = ISA_ROWS, trd: Rows = TRD_ROWS) => twoAccounts(isa, trd);

async function preview(b: Uint8Array, over: Partial<Parameters<typeof previewIbkrImport>[0]> = {}): Promise<IbkrPreview> {
  const stored = await storeReport(b, store());
  return previewIbkrImport({ supabase: db.client(), userId: U, statedPeriod: PERIOD, today: TODAY,
    report: { bytes: b, sha256: stored.sha256, filename: 'r.csv' }, ...over });
}
function confirm(p: IbkrPreview, over: Partial<Parameters<typeof confirmIbkrImport>[0]> = {}) {
  return confirmIbkrImport({ supabase: db.client(), userId: U, statedPeriod: PERIOD, today: TODAY, store: store(),
    runId: p.runId!, reportSha256: p.report.sha256, approvedFingerprint: p.fingerprint!, ...over });
}
const txOf = (pid: string) => db.t.transactions.filter((t) => t.portfolio_id === pid);

// ------------------------------------------------------------ the main path

describe('preview and confirm', () => {
  it('previews both accounts, then imports every row once with its key, and verifies the commit', async () => {
    const b = report();
    const p = await preview(b);
    expect(p.status).toBe('ready');
    expect(p.mode).toBe('preview');
    expect(p.runId).toMatch(/^[0-9a-f-]{36}$/);
    expect(p.accounts!.map((a) => a.portfolio).sort()).toEqual(['IBKR ISA STK', 'IBKR TRD STK']);
    expect(p.statedPeriod).toEqual(PERIOD);
    expect(p.coverage).toMatchObject({ requested: PERIOD, source: 'user_stated', verified: false, acceptedThrough: '2026-03-31', reliesOnStatedCoverage: false });
    expect(p.coverage!.observedActivity.map((a) => [a.portfolio, a.rows, a.firstActivity, a.lastActivity, a.noActivity]).sort()).toEqual([
      ['IBKR ISA STK', 3, '2026-03-02', '2026-03-05', null], ['IBKR TRD STK', 2, '2026-03-02', '2026-03-05', null]]);
    expect(p.plan!.counts.new).toBe(5); // BUY, DIV, FXM (ISA); INT, FXM (TRD)
    expect(db.writes).toEqual([]); // a preview writes no database row

    const out = await confirm(p);
    expect(out.status).toBe('complete');
    expect(db.rpcCalls).toHaveLength(1);
    expect(txOf(PISA)).toHaveLength(3);
    expect(txOf(PTRD)).toHaveLength(2);
    expect(db.t.transactions.every((t) => /^(id|ct):IBKR:/.test(t.source_key))).toBe(true);
    const run = db.run(p.runId!);
    expect(run.coverage_source).toBe('user_stated');
    expect(run.report_path).toBe(path.join(root, p.report.sha256));
    expect(run.reconciliation.report.controls.accounts).toHaveLength(2);
    expect(run.reconciliation.report.coverage).toMatchObject({ source: 'user_stated', verified: false, acceptedThrough: '2026-03-31' });
    expect(run.reconciliation.expected.rows).toHaveLength(5);
    expect(run.reconciliation.readback).toEqual({ ok: true, rows: 5 });
    expect(await importPositions(db.client(), U, [PISA, PTRD])).toEqual({ [PISA]: '2026-03-31', [PTRD]: '2026-03-31' });
    // A user-stated end never becomes a verified position.
    expect(await importPositions(db.client(), U, [PISA, PTRD], { verifiedOnly: true })).toEqual({ [PISA]: null, [PTRD]: null });
  });

  it('imports nothing the second time (same report): every row already imported', async () => {
    const b = report();
    await confirm(await preview(b));
    const again = await preview(b);
    expect(again.plan!.counts).toMatchObject({ already_imported: 5, new: 0 });
    const out = await confirm(again);
    expect(out.status).toBe('nothing_new');
    expect(db.t.transactions).toHaveLength(5);
  });

  it('sends the native rows through the same text the workbook would save', () => {
    const csv = ibkrRowsAsCsv(parseIbkrFlexReport(report(), [{ alias: ISA, portfolio: 'IBKR ISA STK' }, { alias: TRD, portfolio: 'IBKR TRD STK' }]).rows);
    expect(csv.split('\r\n')[0]).toBe('portfolio,ticker,transaction_type,date_time,quantity,price,fee,fxrate,cash_value,notes');
    expect(csv).toContain('"ACME | ACME CORP : TID-1001"'.replace(/"/g, '')); // no quoting needed: no comma
  });
});

// ------------------------------------------------------------ refusals: nothing imported

describe('reports that are refused whole', () => {
  it('a report missing one linked account (e.g. ISA only)', async () => {
    const p = await preview(bytes(accountSet(ISA_ROWS)));
    expect(p.status).toBe('stopped');
    expect(p.stop!.code).toBe('account_missing');
    expect(p.stop!.message).toContain('IBKR TRD STK');
    expect(p.runId).toBeNull();
  });
  it('an unknown account', async () => {
    const p = await preview(twoAccounts(ISA_ROWS, { CashTxn: [cash({ AccountAlias: 'STRANGER' })] }));
    expect(p.stop!.code).toBe('IBKR.UnknownAccount');
  });
  it('no portfolio linked to IBKR', async () => {
    for (const x of db.t.portfolios) x.broker_account_ref = null;
    expect((await preview(report())).stop!.code).toBe('no_ibkr_accounts');
  });
  it('a stated period that does not end before today, or is malformed', async () => {
    expect((await preview(report(), { statedPeriod: { from: '2026-03-01', to: TODAY } })).stop!.code).toBe('period_not_complete');
    expect((await preview(report(), { statedPeriod: { from: '2026-03-31', to: '2026-03-01' } })).stop!.code).toBe('invalid_period');
  });
  it('a row outside the stated period blocks the plan', async () => {
    const p = await preview(report({ ...ISA_ROWS, CashTxn: [cash({ 'Date/Time': '2026-02-20' })] }));
    expect(p.status).toBe('blocked');
    expect(p.plan!.rows.some((r) => r.reason === 'outside_period')).toBe(true);
  });
  it('a row that fails the CSV import rules (C3 negative dividend)', async () => {
    const p = await preview(report({ ...ISA_ROWS, CashTxn: [cash({ Amount: '-4.2' })] }));
    expect(p.stop!.code).toBe('rows_not_valid');
    expect(p.stop!.rows![0].row).toMatch(/^CashTxn line \d+$/);
  });
  it('a portfolio name that is not unique (C18) stops instead of guessing', async () => {
    db.t.portfolios.find((x) => x.id === POTHER)!.import_name = 'ibkr isa stk';
    expect((await preview(report())).stop!.code).toBe('rows_not_valid');
  });
  it('a truncated or empty report', async () => {
    const b = report();
    expect((await preview(b.subarray(0, b.length - 3))).stop!.code).toBe('IBKR.TruncatedReport');
    const p2 = await previewIbkrImport({ supabase: db.client(), userId: U, statedPeriod: PERIOD, today: TODAY,
      report: { bytes: new Uint8Array(0), sha256: 'e'.repeat(64) } });
    expect(p2.stop!.code).toBe('IBKR.EmptyReport');
  });
  it('a report-control failure (unexpected Forex P/L level)', async () => {
    const p = await preview(report({ ...ISA_ROWS, ForexPL: [fx({ LevelOfDetail: 'SUMMARY' })] }));
    expect(p.stop!.code).toBe('IBKR.ControlFailed');
  });
});

// ------------------------------------------------------------ new tickers

describe('new tickers', () => {
  it('cannot be planned until the confirmed assets exist; only the report\'s own tickers can be created', async () => {
    const b = report({ ...ISA_ROWS, Trades: [trade({ Symbol: 'NEWCO', Description: 'NEWCO INC' })] });
    const p = await preview(b);
    expect(p.status).toBe('needs_assets');
    expect(p.fingerprint).toBeNull();
    expect(p.newTickers).toEqual([{ ticker: 'NEWCO', name: null, currency: null, needsManualCurrency: true }]);
    const args = { supabase: db.client(), userId: U, statedPeriod: PERIOD, today: TODAY, store: store(), reportSha256: p.report.sha256 };
    expect((await createIbkrAssets({ ...args, confirmedTickers: ['OTHER'], manualTickerMetadata: {} })).code).toBe('ticker_not_in_report');
    expect((await createIbkrAssets({ ...args, confirmedTickers: ['NEWCO'], manualTickerMetadata: {} })).status).toBe('missing_currency');
    const made = await createIbkrAssets({ ...args, confirmedTickers: ['NEWCO'], manualTickerMetadata: { NEWCO: { currency: 'USD' } as any } });
    expect(made.status).toBe('created');
    expect(db.t.assets.some((a) => a.ticker === 'NEWCO')).toBe(true);
    expect((await preview(b)).status).toBe('ready');
  });
});

// ------------------------------------------------------------ confirm safety

describe('confirm safety', () => {
  it('refuses a report that is not in the store, writing nothing', async () => {
    const p = await preview(report());
    const out = await confirm(p, { reportSha256: 'f'.repeat(64) });
    expect(out).toMatchObject({ status: 'refused', code: 'report_unavailable' });
    expect(db.t.import_runs).toHaveLength(0);
  });
  it('refuses when the data changed since the preview (stale plan), writing no transaction', async () => {
    const p = await preview(report());
    db.t.transactions.push({ id: db.id(), portfolio_id: PISA, asset_id: CASH, type: 'DEP', date: '2026-03-10T00:00:00+00:00',
      quantity: 1, price: 10, fee: 0, cash_value: 10, cash_ccy: 'GBP', settle_value: 10, settle_ccy: 'GBP',
      cash_fx_to_portfolio: null, split_factor: null, notes: null, source_key: null, created_at: '2026-03-10T00:00:00Z' });
    const out = await confirm(p);
    expect(out).toMatchObject({ status: 'failed', code: 'stale_plan' });
    expect(db.rpcCalls).toHaveLength(0);
  });
});

// ------------------------------------------------------------ read-back

describe('read-back after commit', () => {
  it('holds the run when the stored rows differ from the plan: no position, no re-import, portfolios blocked', async () => {
    db.tamper = (r) => (r.type === 'DIV' ? { ...r, cash_value: 999 } : r);
    const p = await preview(report());
    const out = await confirm(p);
    expect(out).toMatchObject({ status: 'held', code: 'readback_mismatch' });
    expect(db.run(p.runId!).reconciliation.readback.ok).toBe(false);
    expect(transferMock.calls).toBe(0);
    expect(await importPositions(db.client(), U, [PISA, PTRD])).toEqual({ [PISA]: null, [PTRD]: null });
    // The same run again: still held, never committed twice.
    expect((await confirm(p)).status).toBe('held');
    expect(db.rpcCalls).toHaveLength(1);
    // A new run for these portfolios is refused while the hold stands.
    db.tamper = null;
    const p2 = await preview(report(ISA_ROWS, { ...TRD_ROWS, CashTxn: [...TRD_ROWS.CashTxn!, cash({ AccountAlias: TRD, Type: 'Deposits/Withdrawals', Symbol: '', Amount: '100', CurrencyPrimary: 'GBP', FXRateToBase: '1', 'Date/Time': '2026-03-20' })] }));
    expect((await confirm(p2)).code).toBe('portfolio_held');
    expect(db.rpcCalls).toHaveLength(1);
  });

  it('leaves the run committed (resumable, no position) when the rows cannot be read back, then completes on retry', async () => {
    const p = await preview(report());
    let failOnce = false;
    const rpc = db.ingestCommit.bind(db);
    db.ingestCommit = (a: any) => { const r = rpc(a); failOnce = true; return r; };
    db.fail = (table, op) => {
      if (failOnce && table === 'transactions' && op === 'select') { failOnce = false; return { code: '08006', message: 'connection lost' }; }
      return null;
    };
    const out = await confirm(p);
    expect(out).toMatchObject({ status: 'committed', code: 'readback_failed' });
    expect(await importPositions(db.client(), U, [PISA])).toEqual({ [PISA]: null });
    const retry = await confirm(p);
    expect(retry.status).toBe('complete');
    expect(db.rpcCalls).toHaveLength(1);
  });
});

// ------------------------------------------------------------ acknowledgements

describe('acknowledging a historical row already recorded (near match)', () => {
  // A TRD incoming transfer stored before C15 with cash_value 0; the report's is blank.
  const TIN_TRD: Rows = { ...TRD_ROWS, Transfers: [xfer({ Quantity: '5', PositionAmount: '60', DateTime: '2026-03-15;09:00:00' })] };
  const STORED_TIN_ID = '00000000-0000-0000-0000-00000000e001';
  const storedTin = (over: Record<string, any> = {}) => ({
    id: STORED_TIN_ID, portfolio_id: PTRD, asset_id: ACME, type: 'TIN', date: '2026-03-15T00:00:00+00:00',
    quantity: 5, price: 12, fee: 0, cash_value: 0, cash_ccy: 'GBP', settle_value: 60, settle_ccy: 'USD',
    cash_fx_to_portfolio: 0.8, split_factor: null, notes: 'ACME | ACME move', source_key: null, created_at: '2026-03-16T00:00:00Z', ...over,
  });
  const ackArgs = (p: IbkrPreview) => ({ supabase: db.client(), userId: U, statedPeriod: PERIOD, today: TODAY, store: store(),
    reportSha256: p.report.sha256, approvedFingerprint: p.fingerprint! });

  it('shows the near match with its only difference, records both sides bound to the reviewed values, and never changes the row', async () => {
    db.t.transactions.push(storedTin());
    const before = JSON.stringify(db.t.transactions);
    const b = report(ISA_ROWS, TIN_TRD);
    const p = await preview(b);
    expect(p.status).toBe('held');
    const item = p.plan!.rows.find((r) => r.reason === 'near_match')!;
    expect(item.transactionId).toBe(STORED_TIN_ID);
    expect(item.differingFields).toEqual(['cash_value']);
    expect(p.plan!.existingReview).toHaveLength(0); // shown once, against the report row

    const rec = await acknowledgeIbkrReviewItems({ ...ackArgs(p), items: [{ portfolioId: PTRD, key: item.sourceKey!, withExisting: true }],
      note: 'Already recorded before C15 (cash value stored as 0). Not imported, not changed.' });
    expect(rec.status).toBe('recorded');
    expect(db.t.import_acknowledgements).toHaveLength(2);
    expect(db.t.import_acknowledgements.every((a) => a.source_key.startsWith('ack1:'))).toBe(true);
    expect(JSON.stringify(db.t.transactions)).toBe(before);

    const p2 = await preview(b);
    expect(p2.status).toBe('ready');
    expect(p2.plan!.rows.find((r) => r.sourceKey === item.sourceKey)!.outcome).toBe('acknowledged');
    expect(p2.plan!.existingReview).toHaveLength(0);
    expect(p2.plan!.acknowledgementsApplied).toBe(2);

    // Confirm imports the other rows only; the stored transfer stays as it was.
    expect((await confirm(p2)).status).toBe('complete');
    expect(db.t.transactions.find((t) => t.id === STORED_TIN_ID)).toEqual(storedTin());
    expect(db.t.transactions.filter((t) => t.type === 'TIN')).toHaveLength(1);
  });

  it('stops applying when the stored transaction or the broker\'s figures change afterwards', async () => {
    db.t.transactions.push(storedTin());
    const b = report(ISA_ROWS, TIN_TRD);
    const p = await preview(b);
    const key = p.plan!.rows.find((r) => r.reason === 'near_match')!.sourceKey!;
    await acknowledgeIbkrReviewItems({ ...ackArgs(p), items: [{ portfolioId: PTRD, key, withExisting: true }], note: 'handled' });
    expect((await preview(b)).status).toBe('ready');

    db.t.transactions[0].price = 12.5; // the stored transaction is edited
    const p3 = await preview(b);
    expect(p3.status).toBe('held');
    expect(p3.plan!.acknowledgementsNotApplied).toBe(2);
    db.t.transactions[0].price = 12;

    // The broker's own figures for the same transfer change (same key, different amount).
    const changed = report(ISA_ROWS, { ...TRD_ROWS, Transfers: [xfer({ Quantity: '5', PositionAmount: '65', DateTime: '2026-03-15;09:00:00' })] });
    const p4 = await preview(changed);
    expect(p4.plan!.rows.find((r) => r.sourceKey === key)!.outcome).toBe('review');
  });

  it('refuses without a note, on a stale preview, for an item that is not open, and for a pairing that is not a near match', async () => {
    db.t.transactions.push(storedTin());
    const p = await preview(report(ISA_ROWS, TIN_TRD));
    const key = p.plan!.rows.find((r) => r.reason === 'near_match')!.sourceKey!;
    const newKey = p.plan!.rows.find((r) => r.outcome === 'new')!.sourceKey!;
    const go = (o: any) => acknowledgeIbkrReviewItems({ ...ackArgs(p), items: [{ portfolioId: PTRD, key }], note: 'x', ...o });
    expect((await go({ note: '  ' })).code).toBe('note_required');
    expect((await go({ approvedFingerprint: 'stale' })).code).toBe('stale_preview');
    expect((await go({ items: [{ portfolioId: PISA, key: newKey }] })).code).toBe('not_open_review_item');
    expect((await go({ items: [{ portfolioId: PTRD, key: 'existing:' + STORED_TIN_ID, withExisting: true }] })).code).toBe('not_open_review_item');
    expect(db.t.import_acknowledgements).toHaveLength(0);
  });

  it('ignores stored acknowledgements that are not bound to values', async () => {
    db.t.transactions.push(storedTin());
    const p = await preview(report(ISA_ROWS, TIN_TRD));
    const key = p.plan!.rows.find((r) => r.reason === 'near_match')!.sourceKey!;
    db.t.import_acknowledgements.push({ id: 'x1', portfolio_id: PTRD, source_key: key, note: 'plain' },
      { id: 'x2', portfolio_id: PTRD, source_key: `existing:${STORED_TIN_ID}`, note: 'plain' });
    const p2 = await preview(report(ISA_ROWS, TIN_TRD));
    expect(p2.status).toBe('held');
    expect(p2.plan!.acknowledgementsNotApplied).toBe(2);
  });
});

// ------------------------------------------------------------ dry run

describe('dry run (analysis only)', () => {
  it('is read-only, has no run id or fingerprint, and uses a labelled stand-in baseline only where none is set', async () => {
    for (const x of db.t.portfolios) x.ingest_baseline = null;
    const before = db.snapshot();
    const b = report();
    const d = await dryRunIbkrImport({ supabase: db.client(), userId: U, statedPeriod: PERIOD, today: TODAY, bytes: b, sha256: 'a'.repeat(64) });
    expect(d.mode).toBe('dry_run_analysis');
    expect(d.runId).toBeNull();
    expect(d.fingerprint).toBeNull();
    expect(d.standInBaselines!.map((s) => s.standIn)).toEqual(['2026-03-31', '2026-03-31']);
    expect(d.plan!.counts.new).toBe(0); // nothing counts as new
    expect(d.plan!.rows.filter((r) => r.outcome === 'review').every((r) => r.reason === 'pre_baseline_unmatched')).toBe(true);
    expect(db.snapshot()).toBe(before);
    expect(db.writes).toEqual([]);
  });

  it('cannot be confirmed: a real confirm recomputes from stored data, where no baseline exists', async () => {
    for (const x of db.t.portfolios) x.ingest_baseline = null;
    const b = report();
    const stored = await storeReport(b, store());
    const p = await preview(b);
    expect(p.status).toBe('blocked'); // the real preview: missing baseline
    const out = await confirmIbkrImport({ supabase: db.client(), userId: U, statedPeriod: PERIOD, today: TODAY, store: store(),
      runId: '00000000-0000-0000-0000-00000000f001', reportSha256: stored.sha256, approvedFingerprint: p.fingerprint! });
    expect(out.status).toBe('failed');
    expect(out.code).toBe('plan_not_ready');
    expect(db.rpcCalls).toHaveLength(0);
    expect(db.t.transactions).toHaveLength(0);
    expect(db.t.portfolios.every((x) => x.ingest_baseline === null)).toBe(true);
  });

  it('names the tickers that are not assets yet, without any lookup', async () => {
    const b = report({ ...ISA_ROWS, Trades: [trade({ Symbol: 'NEWCO', Description: 'NEWCO INC' })] });
    const d = await dryRunIbkrImport({ supabase: db.client(), userId: U, statedPeriod: PERIOD, today: TODAY, bytes: b, sha256: 'a'.repeat(64) });
    expect(d.status).toBe('needs_assets');
    expect(d.newTickers!.map((t) => t.ticker)).toEqual(['NEWCO']);
    expect(network.calls).toEqual([]);
    expect(db.writes).toEqual([]);
  });

  it('a write attempted through the dry-run client throws before reaching the database', async () => {
    const { readOnlyClient } = await import('@/lib/ingest/ibkrImport');
    const ro = readOnlyClient(db.client());
    expect(() => ro.from('transactions').insert({})).toThrow(/not allowed/);
    expect(() => ro.from('import_acknowledgements').upsert({})).toThrow(/not allowed/);
    expect(() => ro.from('portfolios').update({})).toThrow(/not allowed/);
    expect(() => ro.from('portfolios').delete()).toThrow(/not allowed/);
    expect(() => ro.rpc('ingest_commit', {})).toThrow(/not allowed/);
    const { data } = await ro.from('portfolios').select('id').eq('user_id', U);
    expect(data).toHaveLength(3);
    expect(db.writes).toEqual([]);
  });
});

// ------------------------------------------------------------ requested coverage, observed activity, verified completeness
// Amendment approved 2026-12-17: a user-stated end is accepted, never verified;
// it cannot advance the verified position or conceal a later coverage gap.
// Activity dates are information only; dormant accounts are normal.

describe('an overstated report period cannot conceal a coverage gap', () => {
  const LATER = '2026-08-02';
  const OVERSTATED = { from: '2026-03-01', to: '2026-06-30' }; // the file really holds March only
  const JULY = { from: '2026-07-01', to: '2026-07-31' };
  const julyReport = (isaExtra: Record<string, string>[] = []) => twoAccounts(
    { Trades: [trade({ TradeID: '2001', DateTime: '2026-07-02;10:15:00' }), ...isaExtra] },
    { CashTxn: [cash({ AccountAlias: TRD, Type: 'Broker Interest Received', Symbol: '', Amount: '2', CurrencyPrimary: 'GBP', FXRateToBase: '1', 'Date/Time': '2026-07-03' })] });
  const at = (statedPeriod: { from: string; to: string }, confirmations?: { acceptStatedCoverage?: boolean; noActivity?: string[] }) =>
    ({ statedPeriod, today: LATER, ...(confirmations ? { confirmations } : {}) });

  async function importOverstated() {
    const p = await preview(report(), at(OVERSTATED));
    expect(p.status).toBe('ready'); // no warning from the age of the last activity
    expect(p.plan!.holds).toEqual([]);
    expect(p.coverage).toMatchObject({ requested: OVERSTATED, verified: false, acceptedThrough: '2026-06-30' });
    expect(p.coverage!.observedActivity.find((a) => a.portfolioId === PISA)!.lastActivity).toBe('2026-03-05');
    expect((await confirm(p, at(OVERSTATED))).status).toBe('complete');
  }

  it('the overstated end is accepted but never verified', async () => {
    await importOverstated();
    expect(await importPositions(db.client(), U, [PISA, PTRD])).toEqual({ [PISA]: '2026-06-30', [PTRD]: '2026-06-30' });
    expect(await importPositions(db.client(), U, [PISA, PTRD], { verifiedOnly: true })).toEqual({ [PISA]: null, [PTRD]: null });
  });

  it('the next report is held (coverage_unverified): the gap is measured from verified coverage, and nothing is written', async () => {
    await importOverstated();
    const before = db.t.transactions.length;
    const p = await preview(julyReport(), at(JULY));
    expect(p.status).toBe('held');
    expect(p.plan!.holds.map((h) => [h.code, h.portfolio_id]).sort()).toEqual([['coverage_unverified', PISA], ['coverage_unverified', PTRD]]);
    expect(p.plan!.holds[0].detail).toContain('verified only through 2026-02-28');
    const out = await confirm(p, at(JULY));
    expect(out.status).toBe('failed');
    expect(out.code).toBe('plan_not_ready');
    expect(db.t.transactions).toHaveLength(before);
  });

  it('a report covering the gap finds the rows the overstated report never contained', async () => {
    await importOverstated();
    const april = trade({ TradeID: '1501', DateTime: '2026-04-14;10:15:00' }); // the missed row
    const p = await preview(twoAccounts({ ...ISA_ROWS, Trades: [...ISA_ROWS.Trades!, april] }, TRD_ROWS), at({ from: '2026-03-01', to: '2026-07-31' }));
    expect(p.status).toBe('ready');
    expect(p.plan!.counts).toMatchObject({ already_imported: 5, new: 1 });
    expect(p.plan!.rows.find((r) => r.outcome === 'new')!.date).toBe('2026-04-14');
  });

  it('only the user\'s explicit confirmation relies on stated coverage, and it is recorded on the run', async () => {
    await importOverstated();
    const p = await preview(julyReport(), at(JULY, { acceptStatedCoverage: true }));
    expect(p.status).toBe('ready');
    expect(p.coverage!.reliesOnStatedCoverage).toBe(true);
    // The confirmation is part of the approved plan: confirming without it is stale.
    expect((await confirm(p, at(JULY))).code).toBe('stale_plan');
    const p2 = await preview(julyReport(), at(JULY, { acceptStatedCoverage: true }));
    const out = await confirm(p2, at(JULY, { acceptStatedCoverage: true }));
    expect(out.status).toBe('complete');
    expect(db.run(p2.runId!).reconciliation.report.coverage).toMatchObject({ verified: false, reliesOnStatedCoverage: true });
    expect(await importPositions(db.client(), U, [PISA], { verifiedOnly: true })).toEqual({ [PISA]: null });
  });

  it('a confirmation cannot bridge days beyond even the stated coverage', async () => {
    await importOverstated();
    const p = await preview(julyReport(), at({ from: '2026-07-05', to: '2026-07-31' }, { acceptStatedCoverage: true }));
    expect(p.status).toBe('blocked'); // the July 2/3 rows fall outside this stated period
    const fromJul2 = { from: '2026-07-02', to: '2026-07-31' };
    const q = await preview(julyReport(), at(fromJul2, { acceptStatedCoverage: true }));
    expect(q.status).toBe('held');
    expect(q.plan!.holds.map((h) => h.code)).toEqual(['coverage_gap', 'coverage_gap']);
  });

  it('broker-evidenced coverage does advance the verified position: no hold, no confirmation needed', async () => {
    await importOverstated();
    db.t.import_runs.push({ id: '00000000-0000-0000-0000-0000000000e1', user_id: U, broker: 'IBKR', origin: 'automated',
      portfolio_ids: [PISA, PTRD], status: 'complete', coverage_from: '2026-03-01', coverage_to: '2026-06-30',
      complete_through: '2026-06-30', coverage_source: 'broker_request', plan_fingerprint: 'f', created_at: new Date().toISOString() });
    expect(await importPositions(db.client(), U, [PISA], { verifiedOnly: true })).toEqual({ [PISA]: '2026-06-30' });
    expect((await preview(julyReport(), at(JULY))).status).toBe('ready');
  });

  it('an automated run without broker evidence of its period is refused before anything is written', async () => {
    const { confirmIngest } = await import('@/lib/ingest/commit');
    const out = await confirmIngest({ supabase: db.client(), userId: U, runId: '00000000-0000-0000-0000-0000000000e2',
      approvedFingerprint: 'f', origin: 'automated', broker: 'IBKR',
      coverage: { from: '2026-03-01', to: '2026-03-31', completeThrough: '2026-03-31' }, coverageSource: 'user_stated',
      portfolioIds: [PISA], rows: [], report: { sha256: 'a'.repeat(64) } });
    expect(out).toMatchObject({ status: 'refused', code: 'coverage_not_verified' });
    expect(db.writes).toEqual([]);
  });
});

describe('dormant accounts', () => {
  it('an account without rows is refused as missing unless the user confirms it had no activity', async () => {
    const b = twoAccounts(ISA_ROWS, {}); // TRD's section set is present but empty
    const p = await preview(b);
    expect(p.stop!.code).toBe('account_missing');
    expect(p.stop!.message).toContain('confirm that explicitly');
  });

  it('the refusal names the accounts without rows by id and friendly name, so the page can offer the confirmation (batch 2d)', async () => {
    const p = await preview(twoAccounts(ISA_ROWS, {}));
    expect(p.stop!.code).toBe('account_missing');
    expect(p.stop!.accounts).toEqual([{ portfolioId: PTRD, portfolio: 'IBKR TRD STK' }]);
    // Other refusals carry no account list.
    const q = await preview(twoAccounts(ISA_ROWS, { CashTxn: [cash({ AccountAlias: 'STRANGER' })] }));
    expect(q.stop!.accounts).toBeUndefined();
  });

  it('a confirmed dormant account imports normally: no warning, recorded as the user\'s confirmation', async () => {
    const b = twoAccounts(ISA_ROWS, {});
    const c = { confirmations: { noActivity: [PTRD] } };
    const p = await preview(b, c);
    expect(p.status).toBe('ready');
    expect(p.plan!.holds).toEqual([]);
    expect(p.coverage!.observedActivity.find((a) => a.portfolioId === PTRD))
      .toMatchObject({ rows: 0, firstActivity: null, lastActivity: null, noActivity: 'user_confirmed' });
    const out = await confirm(p, c);
    expect(out.status).toBe('complete');
    expect(txOf(PTRD)).toHaveLength(0);
    expect(db.run(p.runId!).reconciliation.report.coverage.observedActivity.find((a: any) => a.portfolioId === PTRD).noActivity).toBe('user_confirmed');
    expect(await importPositions(db.client(), U, [PTRD], { verifiedOnly: true })).toEqual({ [PTRD]: null });
  });

  it('every account dormant: a confirmed report with no rows records nothing new', async () => {
    const c = { confirmations: { noActivity: [PISA, PTRD] } };
    const p = await preview(twoAccounts({}, {}), c);
    expect(p.status).toBe('ready');
    expect((await confirm(p, c)).status).toBe('nothing_new');
  });

  it('a confirmation cannot contradict the report or name a portfolio not linked to IBKR', async () => {
    expect((await preview(report(), { confirmations: { noActivity: [PISA] } })).stop!.code).toBe('no_activity_contradicted');
    expect((await preview(twoAccounts(ISA_ROWS, {}), { confirmations: { noActivity: [PTRD, POTHER] } })).stop!.code).toBe('invalid_confirmation');
  });

  it('a confirmation is bound to the approved preview: confirming without it is refused', async () => {
    const b = twoAccounts(ISA_ROWS, {});
    const p = await preview(b, { confirmations: { noActivity: [PTRD] } });
    const out = await confirm(p);
    expect(out).toMatchObject({ status: 'refused', code: 'account_missing' });
    expect(db.t.transactions).toHaveLength(0);
  });
});
