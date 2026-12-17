// Native IBKR import — second-line guards (batch 2c). Conditions that the
// adapter and the shared validation make unreachable with real input are
// forced here through mocks, to prove the import still stops if they ever
// occur: a row matched to another portfolio, and a row that row building skips.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, chmod } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FakeDb } from './fakeSupabase';
import { ISA_NO, TRD_NO, TRD, twoAccountsV2, trade, cash, fx } from './ibkrFixtures';

const force = vi.hoisted(() => ({ wrongPortfolio: false, skipRow: false }));
vi.mock('@/lib/portfolioNameMatch', async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    matchPortfolioByName: (name: string, index: Map<string, any[]>) => {
      const m = actual.matchPortfolioByName(name, index);
      if (!force.wrongPortfolio || m.status !== 'matched') return m;
      const other = [...index.values()].flat().find((p: any) => p.id !== m.portfolio.id && p.broker_account_ref);
      return { status: 'matched', portfolio: other };
    },
  };
});
vi.mock('@/lib/importTransactions', async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    buildFinalRows: (...a: any[]) => {
      const out = actual.buildFinalRows(...a);
      if (!force.skipRow) return out;
      const [first, ...rest] = out.finalRows;
      return { ...out, finalRows: rest, rowNums: out.rowNums.slice(1),
        skippedCashLeg: [{ row: out.rowNums[0], ticker: first.asset_id, date: first.date, portfolio: 'x', reason: 'no reliable currency conversion' }] };
    },
  };
});
vi.mock('yahoo-finance2', () => ({ default: { quoteSummary: async () => { throw new Error('offline'); } } }));
vi.mock('@/lib/logo', () => ({ fetchCompanyWeburlFromFinnhub: async () => null }));
vi.mock('@/lib/newAssetDomainEnrichment', () => ({ enrichNewAssetDomain: async () => undefined }));

import { previewIbkrImport } from '@/lib/ingest/ibkrImport';
import { storeReport } from '@/lib/ingest/reportStore';
import { loadPlanContext } from '@/lib/ingest/commit';
import { recordAcknowledgements } from '@/lib/ingest/acknowledge';
import { planWithAcknowledgements } from '@/lib/ingest/ackBinding';
import type { PlanInput } from '@/lib/ingest/plan';

const U = '00000000-0000-0000-0000-0000000000a1';
const PISA = '00000000-0000-0000-0000-0000000000b1';
const PTRD = '00000000-0000-0000-0000-0000000000b2';
let db: FakeDb; let root: string;

beforeEach(async () => {
  force.wrongPortfolio = false; force.skipRow = false;
  db = new FakeDb();
  root = await mkdtemp(path.join(os.tmpdir(), 'b2c-guard-'));
  await chmod(root, 0o700);
  db.t.portfolios.push(
    { id: PISA, user_id: U, name: 'I', import_name: 'IBKR ISA STK', base_currency: 'GBP', ingest_baseline: '2026-02-28', broker_account_ref: `IBKR:${ISA_NO}` },
    { id: PTRD, user_id: U, name: 'T', import_name: 'IBKR TRD STK', base_currency: 'GBP', ingest_baseline: '2026-02-28', broker_account_ref: `IBKR:${TRD_NO}` });
  db.t.assets.push({ id: 'cash', ticker: 'CASH.GBP', currency: 'GBP' }, { id: 'acme', ticker: 'ACME', currency: 'USD' });
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function preview() {
  const b = twoAccountsV2({ Trades: [trade()], CashTxn: [cash()], ForexPL: [fx()] },
    { CashTxn: [cash({ AccountAlias: TRD, Type: 'Broker Interest Received', Symbol: '', Amount: '1', CurrencyPrimary: 'GBP', FXRateToBase: '1' })] },
    { from: '2026-03-01', to: '2026-03-31' });
  const s = await storeReport(b, { root });
  return previewIbkrImport({ supabase: db.client(), userId: U, now: new Date('2026-04-02T12:00:00Z'),
    report: { bytes: b, sha256: s.sha256 } });
}

describe('second-line guards', () => {
  it('control: the unforced report is ready', async () => {
    expect((await preview()).status).toBe('ready');
  });
  it('stops if name matching ever put a row in a portfolio other than its account\'s', async () => {
    force.wrongPortfolio = true;
    expect((await preview()).stop?.code).toBe('portfolio_mismatch');
  });
  it('stops if row building ever skipped a row (e.g. a blocked cash leg)', async () => {
    force.skipRow = true;
    const p = await preview();
    expect(p.stop?.code).toBe('rows_not_built');
    expect(p.stop?.rows?.[0].reason).toMatch(/currency conversion/);
  });
});

describe('acknowledgement guards', () => {
  it('loadPlanContext never passes stored keys to the planner directly', async () => {
    db.t.import_acknowledgements.push({ id: 'a', portfolio_id: PISA, source_key: 'id:IBKR:trade:1001', note: 'plain' });
    const ctx = await loadPlanContext(db.client(), U, [PISA]);
    expect(ctx.portfolios[0].acknowledgedKeys).toEqual([]);
    expect(ctx.acknowledgements).toEqual([{ portfolio_id: PISA, source_key: 'id:IBKR:trade:1001' }]);
  });

  it('pairs only a near match with its existing transaction (not, e.g., a changed FX total)', async () => {
    const tx = { id: 'fx1', portfolio_id: PISA, asset_id: 'cash', type: 'FXM', date: '2026-03-02', quantity: 1, price: 0.5, fee: 0,
      cash_value: 0.5, cash_ccy: 'GBP', settle_value: 0.5, settle_ccy: 'GBP', cash_fx_to_portfolio: null, split_factor: null,
      source_key: 'ct:IBKR:fxm|2026-03-02#1', created_at: '2026-03-03T00:00:00Z' };
    const input: PlanInput = { broker: 'IBKR', coverage: { from: '2026-03-01', to: '2026-03-31', completeThrough: '2026-03-31' },
      rows: [{ ...tx, cash_value: 0.6, price: 0.6, settle_value: 0.6, keyKind: 'content', key: 'fxm|2026-03-02' } as any],
      portfolios: [{ portfolioId: PISA, baseline: '2026-02-28', lastCompleteThrough: null, existing: [tx as any], acknowledgedKeys: [] }] };
    const plan = planWithAcknowledgements(input, []).plan;
    expect(plan.rows[0]).toMatchObject({ outcome: 'review', reason: 'fxm_total_changed', transactionId: 'fx1' });
    const out = await recordAcknowledgements({ supabase: db.client(), input, stored: [], approvedFingerprint: plan.fingerprint,
      items: [{ portfolioId: PISA, key: plan.rows[0].sourceKey!, withExisting: true }], note: 'n' });
    expect(out.code).toBe('invalid_pairing');
    expect(db.t.import_acknowledgements).toHaveLength(0);
  });
});
