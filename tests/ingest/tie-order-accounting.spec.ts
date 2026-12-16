// Tied rows (same date/time and portfolio) — batch 2a verification
// (synthetic data only). Power Query keeps no fixed order for tied rows, and
// the native adapter keeps the source report's order instead (approved
// 2026-12-16). This measures, against the real holdings engine, what a
// different order of tied rows changes, and checks that the planner holds for
// review the ties whose order can matter. Nothing here changes the engine or
// the planner.
//
// Finding (2026-12-16, 20,000 random cases each): tied BUYs or tied SELLs of
// one asset leave the share count identical in either order. Money amounts
// can differ only by floating-point noise, at most one unit of the engine's
// own 6-decimal rounding (0.000001): BUY/BUY total cost in 74 cases; SELL/SELL
// realised figures in almost every case (at most 0.0000004) and cost in ~6%.
// ENGINE_UNIT below records that existing engine behaviour; it is not a
// matching tolerance and is not used by any import or comparison.

import { describe, it, expect } from 'vitest';
import { applyTransactionToHolding, type Holding, type Txn } from '@/lib/queries';
import { planIngest, type PlanInput, type ReportRow } from '@/lib/ingest/plan';
import { makeTxn, makeHolding } from '../financial/helpers';

const ENGINE_UNIT = 1e-6;

/** Shares identical; every money figure within one engine rounding unit; nothing else differs. */
function expectOrderInert(x: Holding, y: Holding) {
  const a = x as unknown as Record<string, unknown>; const b = y as unknown as Record<string, unknown>;
  expect(Object.keys(a).sort()).toEqual(Object.keys(b).sort());
  expect(a.total_shares).toBe(b.total_shares);
  for (const k of Object.keys(a)) {
    if (typeof a[k] === 'number' && typeof b[k] === 'number') {
      // At most one rounding unit. A 6-decimal step of 0.000001 is held in
      // floating point as about 0.0000010000076, hence the comparison in units.
      expect(Math.round(Math.abs((a[k] as number) - (b[k] as number)) / ENGINE_UNIT), k).toBeLessThanOrEqual(1);
    } else {
      expect(a[k], k).toEqual(b[k]);
    }
  }
}

function replay(start: Partial<Holding>, txns: Txn[]): Holding {
  const h = makeHolding({ asset_id: 'asset-1', ticker: 'ACME', ...start });
  for (const t of txns) applyTransactionToHolding(h, t);
  return h;
}

// Seeded generator, so the property checks are repeatable.
function rng(seed: number) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}
const dp = (x: number, d: number) => Number(x.toFixed(d));

function buy(r: () => number): Txn {
  const q = dp(1 + r() * 500, r() < 0.5 ? 0 : 4);
  const p = dp(0.5 + r() * 900, 4);
  const fee = dp(r() * 2, 8);
  return makeTxn({ type: 'BUY', quantity: q, price: p, fee, cash_value: dp(q * p + fee, 7), cash_ccy: 'GBP', cash_fx_to_portfolio: 1 });
}
function sell(r: () => number, maxQty: number): Txn {
  const q = dp(1 + r() * (maxQty / 3), 0);
  const p = dp(0.5 + r() * 900, 4);
  const fee = dp(r() * 2, 8);
  return makeTxn({ type: 'SELL', quantity: q, price: p, fee, cash_value: dp(q * p - fee, 7), cash_ccy: 'GBP', cash_fx_to_portfolio: 1 });
}

describe('tied purchases and sales against the holdings engine', () => {
  it('two tied BUYs of one asset: identical shares, money within one engine rounding unit, in either order (2,000 random cases)', () => {
    const r = rng(20261216);
    for (let i = 0; i < 2000; i++) {
      const start = { total_shares: dp(r() * 1000, 0), total_cost: dp(r() * 50000, 6) };
      const a = buy(r); const b = buy(r);
      expectOrderInert(replay(start, [a, b]), replay(start, [b, a]));
    }
  });

  it('two tied SELLs of one asset: identical shares, money within one engine rounding unit, in either order (2,000 random cases)', () => {
    const r = rng(42);
    for (let i = 0; i < 2000; i++) {
      const shares = dp(300 + r() * 3000, 0);
      const start = { total_shares: shares, total_cost: dp(shares * (1 + r() * 400), 6), avg_price: 0 };
      start.avg_price = start.total_cost / start.total_shares;
      const a = sell(r, shares); const b = sell(r, shares);
      expectOrderInert(replay(start, [a, b]), replay(start, [b, a]));
    }
  });

  it('a tied BUY and SELL of one asset can give materially different results, so their order matters', () => {
    const b = makeTxn({ type: 'BUY', quantity: 10, price: 5, fee: 0, cash_value: 50, cash_ccy: 'GBP', cash_fx_to_portfolio: 1 });
    const s = makeTxn({ type: 'SELL', quantity: 10, price: 6, fee: 0, cash_value: 60, cash_ccy: 'GBP', cash_fx_to_portfolio: 1 });
    const x = replay({}, [b, s]); const y = replay({}, [s, b]);
    expect(x.total_shares).toBe(0);
    expect(y.total_shares).toBe(10); // the SELL found nothing to sell
    expect(Math.abs((x.realised_value ?? 0) - (y.realised_value ?? 0))).toBeGreaterThan(1);
  });
});

describe('the planner holds tied rows whose order can matter', () => {
  const P = 'p-1'; const A = 'a-acme'; const CASH = 'a-cash';
  const row = (over: Partial<ReportRow>, n: number): ReportRow => ({
    portfolio_id: P, asset_id: A, type: 'BUY', date: '2026-06-10',
    quantity: 10, price: 5, fee: 1, cash_value: 51, cash_ccy: 'GBP',
    settle_value: null, settle_ccy: null, cash_fx_to_portfolio: 1, split_factor: null,
    keyKind: 'id', key: `trade:${n}`, brokerTime: '2026-06-10T14:30:00+00:00', ...over,
  });
  const plan = (rows: ReportRow[]) => planIngest({
    broker: 'IBKR',
    coverage: { from: '2026-06-01', to: '2026-06-30', completeThrough: '2026-06-30' },
    portfolios: [{ portfolioId: P, baseline: '2026-05-31', lastCompleteThrough: null, existing: [], acknowledgedKeys: [] }],
    rows,
  } satisfies PlanInput);
  const outcomes = (rows: ReportRow[]) => plan(rows).rows.map((r) => `${r.outcome}${r.reason ? `:${r.reason}` : ''}`);

  it('tied BUYs (inert) are imported', () => {
    expect(outcomes([row({}, 1), row({ quantity: 3, cash_value: 16 }, 2)])).toEqual(['new', 'new']);
  });

  it('tied SELLs are held for review (cautious: they are inert by the check above, but no order evidence exists)', () => {
    expect(outcomes([row({ type: 'SELL' }, 1), row({ type: 'SELL', quantity: 3, cash_value: 14 }, 2)]))
      .toEqual(['review:ordering_uncertain', 'review:ordering_uncertain']);
  });

  it('a tied BUY and SELL of one asset is held for review', () => {
    expect(outcomes([row({}, 1), row({ type: 'SELL' }, 2)])).toEqual(['review:ordering_uncertain', 'review:ordering_uncertain']);
  });

  it('a BUY and SELL of one asset with distinct times are imported in time order', () => {
    expect(outcomes([row({ type: 'SELL', brokerTime: '2026-06-10T15:00:00+00:00' }, 2), row({}, 1)])).toEqual(['new', 'new']);
  });

  it('tied cash-only rows are imported', () => {
    const cash = (n: number, type: string) => row({ asset_id: CASH, type, quantity: 1, price: 2, fee: 0, cash_value: 2, keyKind: 'content', key: `cash|${n}`, brokerTime: null }, n);
    expect(outcomes([cash(1, 'DIV'), cash(2, 'OTR')])).toEqual(['new', 'new']);
  });
});
