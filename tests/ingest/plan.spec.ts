// Broker ingestion planner — batch 3a acceptance tests (synthetic data only).
// docs/BROKER-INGESTION-DESIGN.md §2, §3, §5–§7.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  planIngest, canonicalNumber, nextBusinessDay, EXISTING_ACK_PREFIX, mirrorTriggerWouldChange,
  type PlanInput, type ReportRow, type NumLike, type ExistingTransaction, type PortfolioContext, type IngestPlan,
} from '@/lib/ingest/plan';

// ------------------------------------------------------------ synthetic fixtures
const P1 = 'p-0001';
const P2 = 'p-0002';
const ASSET = 'a-acme';
const ASSET2 = 'a-bolt';
const CASH = 'a-cash-gbp';

const CASH_TYPES = new Set(['DIV', 'INT', 'DEP', 'WIT', 'FEE', 'OTR', 'FXM']);

/** A report row in stored-column form. Defaults: a BUY of 10 ACME at 5. */
function rr(over: Partial<ReportRow> & { key: string }): ReportRow {
  const type = over.type ?? 'BUY';
  const cash = CASH_TYPES.has(type);
  return {
    portfolio_id: P1,
    asset_id: cash ? CASH : ASSET,
    type,
    date: '2026-03-10',
    quantity: cash ? 0 : 10,
    price: cash ? 0 : 5,
    fee: 0,
    cash_value: cash ? 12.34 : 50,
    cash_ccy: 'GBP',
    settle_value: cash ? 0 : 50,
    settle_ccy: 'GBP',
    cash_fx_to_portfolio: null,
    split_factor: null,
    keyKind: 'id',
    brokerTime: `${over.date ?? '2026-03-10'}T10:00:00Z`,
    notes: null,
    ...over,
  };
}

let txSeq = 0;
/** An existing stored transaction with the same financial content as rr(). */
function tx(over: Partial<ExistingTransaction> = {}, from?: ReportRow): ExistingTransaction {
  txSeq += 1;
  const base = from ?? rr({ key: 'unused' });
  const { keyKind: _k, key: _key, brokerTime: _t, notes: _n, label: _l, ...fin } = base;
  return {
    ...fin,
    id: `t-${String(txSeq).padStart(4, '0')}`,
    source_key: null,
    created_at: `2026-01-01T00:00:00.${String(txSeq).padStart(3, '0')}Z`,
    ...over,
  };
}

function ctx(over: Partial<PortfolioContext> = {}): PortfolioContext {
  return { portfolioId: P1, baseline: '2026-03-05', lastCompleteThrough: null, existing: [], acknowledgedKeys: [], ...over };
}

function input(rows: ReportRow[], over: Partial<PlanInput> = {}, c: Partial<PortfolioContext> = {}): PlanInput {
  return {
    broker: 'IBKR',
    coverage: { from: '2026-03-01', to: '2026-03-31', completeThrough: '2026-03-31' },
    portfolios: [ctx(c)],
    rows,
    ...over,
  };
}

const outcomes = (p: IngestPlan) => p.rows.map((r) => [r.outcome, r.reason]);

/** Simulates a successful commit of a ready plan (what ingest_commit will do), for idempotence tests. */
function applyPlan(inp: PlanInput, plan: IngestPlan): PlanInput {
  expect(plan.status).toBe('ready');
  return {
    ...inp,
    portfolios: inp.portfolios.map((p) => {
      const adopted = new Map(plan.adoptions.map((a) => [a.transaction_id, a.source_key]));
      const existing = p.existing.map((t) => (adopted.has(t.id) ? { ...t, source_key: adopted.get(t.id)! } : t));
      for (const n of plan.newRows.filter((r) => r.portfolio_id === p.portfolioId)) {
        const { index: _i, notes: _n, source_key, ...fin } = n;
        existing.push(tx({ ...fin, source_key }));
      }
      return { ...p, existing, lastCompleteThrough: inp.coverage.completeThrough };
    }),
  };
}

function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object') {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

// ------------------------------------------------------------ duplicates (§2)
describe('duplicates', () => {
  it('genuine identical transactions (twins) stay distinct, with stable occurrence numbers', () => {
    const a = rr({ key: 'T:DIV|2026-03-10|X', keyKind: 'content', type: 'DIV' });
    const b = rr({ key: 'T:DIV|2026-03-10|X', keyKind: 'content', type: 'DIV' });
    const plan = planIngest(input([a, b]));
    expect(plan.status).toBe('ready');
    expect(plan.counts.new).toBe(2);
    expect(plan.newRows.map((r) => r.source_key).sort()).toEqual(['ct:IBKR:T:DIV|2026-03-10|X#1', 'ct:IBKR:T:DIV|2026-03-10|X#2']);
  });

  it('the same ID twice in one report blocks the run', () => {
    const plan = planIngest(input([rr({ key: 'T:1' }), rr({ key: 'T:1', quantity: 3 })]));
    expect(plan.status).toBe('blocked');
    expect(outcomes(plan)).toEqual([['rejected', 'duplicate_id_in_report'], ['rejected', 'duplicate_id_in_report']]);
  });

  it('the same ID twice across two portfolios of one report also blocks', () => {
    const plan = planIngest(input([rr({ key: 'T:1' }), rr({ key: 'T:1', portfolio_id: P2 })],
      { portfolios: [ctx(), ctx({ portfolioId: P2 })] }));
    expect(plan.status).toBe('blocked');
  });

  it('an existing key with different stored values is a conflicting record (hard stop)', () => {
    const r = rr({ key: 'T:1' });
    const stored = tx({ source_key: 'id:IBKR:T:1', quantity: 11 }, r);
    const plan = planIngest(input([r], {}, { existing: [stored] }));
    expect(plan.status).toBe('blocked');
    expect(outcomes(plan)).toEqual([['rejected', 'conflicting_record']]);
  });

  it('an ID already stored under another portfolio is stopped (cross-account)', () => {
    const plan = planIngest(input([rr({ key: 'T:1' })], { keysInOtherPortfolios: [{ portfolio_id: P2, source_key: 'id:IBKR:T:1' }] }));
    expect(plan.status).toBe('blocked');
    expect(outcomes(plan)).toEqual([['rejected', 'id_in_other_portfolio']]);
  });

  it('an ID stored under another portfolio in the same run is stopped too', () => {
    const r = rr({ key: 'T:1' });
    const plan = planIngest(input([r], { portfolios: [ctx(), ctx({ portfolioId: P2, existing: [tx({ portfolio_id: P2, source_key: 'id:IBKR:T:1' }, r)] })] }));
    expect(outcomes(plan)).toEqual([['rejected', 'id_in_other_portfolio']]);
  });

  it('a content-keyed near-duplicate (different key, same date/type/asset/amount) is held for review', () => {
    const r = rr({ key: 'T:DIV|new', keyKind: 'content', type: 'DIV' });
    const other = tx({ source_key: 'ct:IBKR:T:DIV|old#1', notes: 'x' }, rr({ key: 'z', type: 'DIV' }));
    const plan = planIngest(input([r, rr({ key: 'T:DIV|old', keyKind: 'content', type: 'DIV' })], {}, { existing: [other] }));
    expect(plan.rows[0]).toMatchObject({ outcome: 'review', reason: 'near_duplicate' });
    expect(plan.rows[1]).toMatchObject({ outcome: 'already_imported' });
    expect(plan.status).toBe('held');
  });

  it('an existing key with identical values is already imported', () => {
    const r = rr({ key: 'T:1' });
    const plan = planIngest(input([r], {}, { existing: [tx({ source_key: 'id:IBKR:T:1' }, r)] }));
    expect(outcomes(plan)).toEqual([['already_imported', null]]);
    expect(plan.status).toBe('ready');
  });
});

// ------------------------------------------------------------ broker qualification (acceptance point 1)
describe('broker-qualified keys', () => {
  it('every stored key carries its kind and broker', () => {
    const plan = planIngest(input([rr({ key: '123' }), rr({ key: 'DIV|x', keyKind: 'content', type: 'DIV' })]));
    expect(plan.newRows.map((r) => r.source_key).sort()).toEqual(['ct:IBKR:DIV|x#1', 'id:IBKR:123']);
  });

  it('the same identifier from another broker in another portfolio is not a cross-account conflict', () => {
    const plan = planIngest(input([rr({ key: '123' })],
      { keysInOtherPortfolios: [{ portfolio_id: P2, source_key: 'id:T212:123' }] }));
    expect(outcomes(plan)).toEqual([['new', null]]);
    expect(plan.status).toBe('ready');
  });

  it('the same identifier from the same broker in another portfolio is still stopped', () => {
    const plan = planIngest(input([rr({ key: '123' })],
      { keysInOtherPortfolios: [{ portfolio_id: P2, source_key: 'id:IBKR:123' }] }));
    expect(outcomes(plan)).toEqual([['rejected', 'id_in_other_portfolio']]);
  });

  it("another broker's stored key with the same identifier is not mistaken for this row", () => {
    const r = rr({ key: '123' });
    const foreign = tx({ source_key: 'id:T212:123', quantity: 99 }, r); // would be a conflict if keys were unqualified
    const plan = planIngest(input([r], {}, { existing: [foreign] }));
    expect(plan.rows[0].outcome).not.toBe('rejected');
    expect(plan.rows[0].outcome).not.toBe('already_imported');
  });

  it('a report without a recognised broker is blocked', () => {
    const plan = planIngest(input([rr({ key: '123' })], { broker: 'XYZ' as never }));
    expect(plan.status).toBe('blocked');
    expect(plan.hardStops.map((h) => h.code)).toEqual(['invalid_broker']);
    expect(outcomes(plan)).toEqual([['rejected', 'invalid_broker']]);
  });

  it('the fingerprint depends on the broker', () => {
    const a = planIngest(input([rr({ key: '123' })]));
    const b = planIngest(input([rr({ key: '123' })], { broker: 'T212' }));
    expect(b.fingerprint).not.toBe(a.fingerprint);
  });
});

// ------------------------------------------------------------ distinct broker IDs (acceptance point 2)
describe('distinct trustworthy IDs are not held as near matches', () => {
  it('two new rows with different IDs, same asset, type, date and amount are both imported', () => {
    const plan = planIngest(input([rr({ key: '1' }), rr({ key: '2' })]));
    expect(outcomes(plan)).toEqual([['new', null], ['new', null]]);
  });

  it('a new ID row is not held by an imported row with a different ID on the same asset, type, date and amount', () => {
    const plan = planIngest(input([rr({ key: '2' })], {}, { existing: [tx({ source_key: 'id:IBKR:1' })] }));
    expect(outcomes(plan)).toEqual([['new', null]]);
  });

  it('after one ID adopts its exact CSV copy, a second distinct ID on the same day is imported', () => {
    const a = rr({ key: '1' });
    const b = rr({ key: '2', brokerTime: '2026-03-10T11:00:00Z', quantity: 4, settle_value: 20, cash_value: 20 });
    const plan = planIngest(input([a, b], {}, { existing: [tx({}, a)] }));
    expect(outcomes(plan)).toEqual([['adopt', null], ['new', null]]);
  });

  it('an acknowledged HoldingsHub-only row no longer holds later broker rows on the same asset, type and date', () => {
    const manual = tx({ quantity: 1, settle_value: 5, cash_value: 5 });
    const r = rr({ key: '7' });
    expect(planIngest(input([r], {}, { existing: [manual] })).rows[0]).toMatchObject({ outcome: 'review', reason: 'near_match' });
    const plan = planIngest(input([r], {}, { existing: [manual], acknowledgedKeys: [EXISTING_ACK_PREFIX + manual.id] }));
    expect(outcomes(plan)).toEqual([['new', null]]);
    expect(plan.status).toBe('ready');
  });

  it('an unacknowledged, unkeyed row that could be a CSV copy of the trade still holds it (never guessed)', () => {
    const r = rr({ key: '7' });
    const csvCopy = tx({ fee: 1.5 }, r); // same trade typed with a different fee
    expect(planIngest(input([r], {}, { existing: [csvCopy] })).rows[0]).toMatchObject({ outcome: 'review', reason: 'near_match' });
  });
});

// ------------------------------------------------------------ baseline comparison (§3)
describe('historical matching and baseline', () => {
  it('an exact single match is adopted, in ingest_commit adoption format', () => {
    const r = rr({ key: 'T:1', date: '2026-03-03' });
    const old = tx({}, r);
    const plan = planIngest(input([r], {}, { existing: [old] }));
    expect(outcomes(plan)).toEqual([['adopt', null]]);
    expect(plan.adoptions).toEqual([{
      transaction_id: old.id, source_key: 'id:IBKR:T:1',
      expected: { portfolio_id: P1, asset_id: ASSET, type: 'BUY', date: '2026-03-03', quantity: 10, price: 5, fee: 0, cash_value: 50 },
    }]);
    expect(plan.status).toBe('ready');
  });

  it('numeric text and numbers compare by value (1.50 = 1.5), not by representation', () => {
    const r = rr({ key: 'T:1', date: '2026-03-03', price: 5 });
    const plan = planIngest(input([r], {}, { existing: [tx({ price: '5.000', quantity: '10', cash_value: '50.0' }, r)] }));
    expect(outcomes(plan)).toEqual([['adopt', null]]);
  });

  it.each([
    ['quantity', 11], ['price', 5.01], ['fee', 1], ['cash_value', 49.99], ['cash_ccy', 'USD'],
    ['settle_value', 51], ['settle_ccy', 'USD'], ['cash_fx_to_portfolio', 1.2], ['split_factor', 2], ['asset_id', ASSET2],
  ])('an exact match needs every financial field equal: differing %s is not adopted', (field, value) => {
    const r = rr({ key: 'T:1', date: '2026-03-03' });
    const plan = planIngest(input([r], {}, { existing: [tx({ [field]: value } as Partial<ExistingTransaction>, r)] }));
    expect(plan.adoptions).toEqual([]);
    expect(plan.rows[0].outcome).toBe('review'); // near match, or pre-baseline unmatched if asset differs
    expect(plan.status).toBe('held');
  });

  it('notes are not financial: a different note still adopts', () => {
    const r = rr({ key: 'T:1', date: '2026-03-03', notes: 'broker text' });
    const plan = planIngest(input([r], {}, { existing: [tx({ notes: 'typed by hand' }, r)] }));
    expect(outcomes(plan)).toEqual([['adopt', null]]);
  });

  it('one-to-one: two report rows never adopt the same existing transaction', () => {
    const a = rr({ key: 'T:1', date: '2026-03-03' });
    const b = rr({ key: 'T:2', date: '2026-03-03' });
    const plan = planIngest(input([a, b], {}, { existing: [tx({}, a)] }));
    expect(plan.adoptions).toEqual([]);
    expect(outcomes(plan)).toEqual([['review', 'ambiguous_match'], ['review', 'ambiguous_match']]);
    expect(plan.existingReview.map((e) => e.reason)).toEqual(['ambiguous_match']);
  });

  it('one-to-one: one report row never adopts one of two identical existing rows', () => {
    const a = rr({ key: 'T:1', date: '2026-03-03' });
    const plan = planIngest(input([a], {}, { existing: [tx({}, a), tx({}, a)] }));
    expect(plan.adoptions).toEqual([]);
    expect(outcomes(plan)).toEqual([['review', 'ambiguous_match']]);
    expect(plan.existingReview).toHaveLength(2);
  });

  it('one-to-one: equal counts of twins pair each existing row exactly once', () => {
    const a = rr({ key: 'T:X', keyKind: 'content', date: '2026-03-03', type: 'DIV' });
    const e1 = tx({}, a);
    const e2 = tx({}, a);
    const plan = planIngest(input([a, { ...a }], {}, { existing: [e1, e2] }));
    expect(plan.counts.adopt).toBe(2);
    expect(new Set(plan.adoptions.map((x) => x.transaction_id))).toEqual(new Set([e1.id, e2.id]));
    expect(new Set(plan.adoptions.map((x) => x.source_key)).size).toBe(2);
  });

  // Batch 2b: adoption writes source_key only. The mirror_settle_to_cash
  // trigger would also fill an empty cash value/currency of a BUY/SELL from its
  // settlement values, so such an exact match is held for review, not adopted.
  it.each([
    ['BUY with empty cash value and a settlement value', { type: 'BUY', cash_value: null }],
    ['SELL with empty cash value and a settlement value', { type: 'SELL', cash_value: null }],
    ['BUY with empty cash value and currency, only a settlement currency', { type: 'BUY', cash_value: null, cash_ccy: null, settle_value: null }],
    ['SELL with empty cash value and currency and full settlement values', { type: 'SELL', cash_value: null, cash_ccy: null }],
  ] as [string, Partial<ReportRow>][])('an exact match the mirror trigger would change is held for review: %s', (_l, over) => {
    const r = rr({ key: 'T:1', date: '2026-03-03', ...over });
    const old = tx({}, r);
    const plan = planIngest(input([r], {}, { existing: [old] }));
    expect(plan.adoptions).toEqual([]);
    expect(plan.rows[0]).toMatchObject({ outcome: 'review', reason: 'adoption_would_change', transactionId: old.id });
    expect(plan.rows[0].detail).toMatch(/not adopted automatically/);
    expect(plan.existingReview).toEqual([]); // shown once, against the report row
    expect(plan.status).toBe('held');
    expect(plan.newRows).toEqual([]); // never imported as a second copy either
  });

  it.each([
    ['BUY with cash value and currency present', { type: 'BUY' }],
    ['BUY with empty cash value and no settlement value', { type: 'BUY', cash_value: null, settle_value: null }],
    ['BUY with empty cash and settlement sides', { type: 'BUY', cash_value: null, cash_ccy: null, settle_value: null, settle_ccy: null }],
    ['TIN with empty cash value (the trigger covers BUY/SELL only)', { type: 'TIN', cash_value: null }],
    ['DIV with empty cash side and a settlement side', { type: 'DIV', cash_value: null, cash_ccy: null }],
  ] as [string, Partial<ReportRow>][])('an exact match the trigger would not change is still adopted: %s', (_l, over) => {
    const r = rr({ key: 'T:1', date: '2026-03-03', ...over });
    const plan = planIngest(input([r], {}, { existing: [tx({}, r)] }));
    expect(outcomes(plan)).toEqual([['adopt', null]]);
  });

  it('mirrorTriggerWouldChange follows the trigger: BUY/SELL only, empty cash side with a settlement side', () => {
    const base = { type: 'BUY', cash_value: 1, settle_value: 1, cash_ccy: 'GBP', settle_ccy: 'GBP' };
    expect(mirrorTriggerWouldChange(base)).toBe(false);
    expect(mirrorTriggerWouldChange({ ...base, cash_value: null })).toBe(true);
    expect(mirrorTriggerWouldChange({ ...base, cash_value: 0 })).toBe(false); // zero is a value, not empty
    expect(mirrorTriggerWouldChange({ ...base, cash_ccy: null })).toBe(true);
    expect(mirrorTriggerWouldChange({ ...base, cash_value: null, settle_value: null })).toBe(false);
    expect(mirrorTriggerWouldChange({ ...base, type: 'Sell', cash_ccy: null })).toBe(true);
    expect(mirrorTriggerWouldChange({ ...base, type: 'TOT', cash_value: null })).toBe(false);
  });

  it('a near match (same day, different amount) goes to review, never guessed', () => {
    const r = rr({ key: 'T:1', date: '2026-03-03' });
    const plan = planIngest(input([r], {}, { existing: [tx({ quantity: 9, settle_value: 45, cash_value: 45 }, r)] }));
    expect(outcomes(plan)).toEqual([['review', 'near_match']]);
    expect(plan.existingReview).toEqual([]); // shown once, through the report row
  });

  it('a one-day date shift with the same amount (the T212 +1h case) goes to review', () => {
    const r = rr({ key: 'T:1', date: '2026-03-04' });
    const plan = planIngest(input([r], {}, { existing: [tx({ date: '2026-03-03' }, r)] }));
    expect(outcomes(plan)).toEqual([['review', 'near_match']]);
  });

  it('a new row after the baseline is imported', () => {
    const plan = planIngest(input([rr({ key: 'T:1', date: '2026-03-10' })]));
    expect(outcomes(plan)).toEqual([['new', null]]);
    expect(plan.newRows[0]).toMatchObject({ source_key: 'id:IBKR:T:1', date: '2026-03-10' });
  });

  it('a report-only row on or before the baseline goes to review', () => {
    const plan = planIngest(input([rr({ key: 'T:1', date: '2026-03-05' })]));
    expect(outcomes(plan)).toEqual([['review', 'pre_baseline_unmatched']]);
    expect(plan.newRows).toEqual([]);
  });

  it('a HoldingsHub-only row within the period goes to review; outside the period it does not', () => {
    const inPeriod = tx({ date: '2026-03-02' });
    const before = tx({ date: '2026-02-27' });
    const plan = planIngest(input([], {}, { existing: [inPeriod, before] }));
    expect(plan.existingReview).toEqual([expect.objectContaining({
      transactionId: inPeriod.id, reason: 'holdingshub_only', ackKey: EXISTING_ACK_PREFIX + inPeriod.id })]);
    expect(plan.status).toBe('held');
  });

  it('an imported (keyed) row in the period that the report no longer contains goes to review', () => {
    const plan = planIngest(input([], {}, { existing: [tx({ source_key: 'id:IBKR:T:9', date: '2026-03-12' })] }));
    expect(plan.existingReview.map((e) => e.reason)).toEqual(['missing_from_report']);
  });

  it('acknowledged rows are honoured on both sides', () => {
    const r = rr({ key: 'T:1', date: '2026-03-05' });
    const hhOnly = tx({ date: '2026-03-02' });
    const plan = planIngest(input([r], {}, { existing: [hhOnly], acknowledgedKeys: ['id:IBKR:T:1', EXISTING_ACK_PREFIX + hhOnly.id] }));
    expect(outcomes(plan)).toEqual([['acknowledged', null]]);
    expect(plan.existingReview).toEqual([]);
    expect(plan.status).toBe('ready');
    expect(plan.newRows).toEqual([]);
  });

  it('every input row gets exactly one outcome, so nothing is dropped silently', () => {
    const stored = rr({ key: 'T:old', date: '2026-03-02' });
    const rows = [
      stored,                                                       // already imported
      rr({ key: 'T:adopt', date: '2026-03-03', quantity: 7, settle_value: 35, cash_value: 35 }), // adopt
      rr({ key: 'T:new', date: '2026-03-12', asset_id: ASSET2 }),   // new
      rr({ key: 'T:late', date: '2026-04-02' }),                    // rejected: outside period
      rr({ key: 'T:def', date: '2026-03-31', asset_id: ASSET2 }),   // deferred (complete-through 03-30)
      rr({ key: 'T:pre', date: '2026-03-04', asset_id: ASSET2 }),   // review: pre-baseline
      rr({ key: 'T:ack', date: '2026-03-04', type: 'DIV' }),        // acknowledged
    ];
    const inp = input(rows, { coverage: { from: '2026-03-01', to: '2026-03-31', completeThrough: '2026-03-30' } }, {
      existing: [tx({ source_key: 'id:IBKR:T:old' }, stored), tx({}, rows[1])],
      acknowledgedKeys: ['id:IBKR:T:ack'],
    });
    const plan = planIngest(inp);
    expect(plan.rows).toHaveLength(rows.length);
    expect(plan.rows.map((r) => r.index)).toEqual(rows.map((_, i) => i));
    expect(plan.rows.map((r) => r.outcome)).toEqual(
      ['already_imported', 'adopt', 'new', 'rejected', 'deferred', 'review', 'acknowledged']);
    expect(Object.values(plan.counts).reduce((a, b) => a + b, 0)).toBe(rows.length);
    expect(plan.status).toBe('blocked');
  });
});

// ------------------------------------------------------------ coverage (§5)
describe('coverage', () => {
  const cov = (completeThrough: string, from = '2026-03-01', to = '2026-03-31') => ({ coverage: { from, to, completeThrough } });

  it('rows after the complete-through date are deferred, never dropped', () => {
    const plan = planIngest(input([rr({ key: 'T:1', date: '2026-03-20' })], cov('2026-03-19')));
    expect(outcomes(plan)).toEqual([['deferred', 'after_complete_through']]);
    expect(plan.status).toBe('ready');
    expect(plan.newRows).toEqual([]);
  });

  it('a row outside the stated period fails the run', () => {
    const plan = planIngest(input([rr({ key: 'T:1', date: '2026-02-28' })]));
    expect(outcomes(plan)).toEqual([['rejected', 'outside_period']]);
    expect(plan.status).toBe('blocked');
  });

  it('an inconsistent covered period fails the run', () => {
    const plan = planIngest(input([rr({ key: 'T:1' })], cov('2026-04-02')));
    expect(plan.status).toBe('blocked');
    expect(plan.hardStops.map((h) => h.code)).toEqual(['invalid_coverage']);
    expect(outcomes(plan)).toEqual([['rejected', 'invalid_coverage']]);
  });

  it("a day's FX gain/loss imports only after one more business day is covered", () => {
    const fxm = rr({ key: 'T:FXM|2026-03-13', keyKind: 'content', type: 'FXM', date: '2026-03-13', cash_value: -1.25 }); // Friday
    expect(planIngest(input([fxm], cov('2026-03-13'))).rows[0]).toMatchObject({ outcome: 'deferred', reason: 'fxm_not_final' });
    expect(planIngest(input([fxm], cov('2026-03-15'))).rows[0]).toMatchObject({ outcome: 'deferred', reason: 'fxm_not_final' }); // Sunday
    expect(planIngest(input([fxm], cov('2026-03-16'))).rows[0]).toMatchObject({ outcome: 'new' }); // Monday
  });

  it('business days skip weekends and UK/US market holidays', () => {
    // Thu 2 Apr 2026 -> Good Friday (UK+US) -> weekend -> Easter Monday (UK) -> Tue 7 Apr
    expect(nextBusinessDay('2026-04-02')).toBe('2026-04-07');
    expect(nextBusinessDay('2026-03-13')).toBe('2026-03-16'); // Fri -> Mon
  });

  it('a changed FX total is held for review, never adjusted', () => {
    const fxm = rr({ key: 'T:FXM|2026-03-10', keyKind: 'content', type: 'FXM', cash_value: -1.25 });
    const stored = tx({ source_key: 'ct:IBKR:T:FXM|2026-03-10#1', cash_value: -1.2 }, fxm);
    const plan = planIngest(input([fxm], {}, { existing: [stored] }));
    expect(outcomes(plan)).toEqual([['review', 'fxm_total_changed']]);
    expect(plan.newRows).toEqual([]);
    expect(plan.adoptions).toEqual([]);
    expect(plan.status).toBe('held');
  });

  it('a gap since the last complete-through date holds the run', () => {
    const r = rr({ key: 'T:1', date: '2026-03-20' });
    const gap = planIngest(input([r], cov('2026-03-31', '2026-03-15'), { lastCompleteThrough: '2026-03-10' }));
    expect(gap.holds.map((h) => h.code)).toEqual(['coverage_gap']);
    expect(gap.status).toBe('held');
    const noGap = planIngest(input([r], cov('2026-03-31', '2026-03-11'), { lastCompleteThrough: '2026-03-10' }));
    expect(noGap.holds).toEqual([]);
    // first run: measured from the baseline
    expect(planIngest(input([r], cov('2026-03-31', '2026-03-07'))).holds.map((h) => h.code)).toEqual(['coverage_gap']);
  });

  it('a gap bridged only by user-stated coverage holds until the user explicitly relies on it (amendment 2026-12-17)', () => {
    const r = rr({ key: 'T:1', date: '2026-03-20' });
    // Verified through the baseline (03-05); earlier user-stated runs reach 03-14.
    const stated = { lastCompleteThrough: null, statedCompleteThrough: '2026-03-14' };
    const held = planIngest(input([r], cov('2026-03-31', '2026-03-15'), stated));
    expect(held.holds.map((h) => h.code)).toEqual(['coverage_unverified']);
    expect(held.status).toBe('held');
    const relied = planIngest(input([r], cov('2026-03-31', '2026-03-15'), { ...stated, acceptStatedCoverage: true }));
    expect(relied.holds).toEqual([]);
    expect(relied.fingerprint).not.toBe(held.fingerprint); // the reliance is part of the approved plan
    // Beyond even the stated coverage: a real gap, which no confirmation bridges.
    const beyond = planIngest(input([r], cov('2026-03-31', '2026-03-17'), { ...stated, acceptStatedCoverage: true }));
    expect(beyond.holds.map((h) => h.code)).toEqual(['coverage_gap']);
    // Verified coverage needs no confirmation.
    expect(planIngest(input([r], cov('2026-03-31', '2026-03-15'), { lastCompleteThrough: '2026-03-14' })).holds).toEqual([]);
  });

  it('a portfolio without a baseline blocks the run', () => {
    const plan = planIngest(input([rr({ key: 'T:1' })], {}, { baseline: null }));
    expect(plan.status).toBe('blocked');
    expect(plan.hardStops.map((h) => h.code)).toEqual(['missing_baseline']);
  });

  it('an existing transaction dated as a timestamp (not a plain date) blocks the run', () => {
    const plan = planIngest(input([], {}, { existing: [tx({ date: '2026-03-02T00:00:00+00:00' })] }));
    expect(plan.status).toBe('blocked');
  });
});

// ------------------------------------------------------------ ordering (§7)
describe('ordering', () => {
  it('cash-only rows are appended even on a busy day', () => {
    const sell = tx({ type: 'SELL', date: '2026-03-10' });
    const plan = planIngest(input([rr({ key: 'T:d', type: 'DIV', brokerTime: null })], {}, { existing: [sell] }));
    expect(outcomes(plan)).toEqual([['new', null]]);
  });

  it('a holdings row whose same-day rows are all BUYs is appended', () => {
    const plan = planIngest(input([rr({ key: 'T:b', brokerTime: null, quantity: 1, settle_value: 5, cash_value: 5 })], {},
      { existing: [tx({ source_key: 'id:IBKR:T:a' })] }));
    expect(outcomes(plan)).toEqual([['new', null]]);
  });

  it('a same-day holdings row that would replay in the wrong order is held', () => {
    const sell = rr({ key: 'T:s', type: 'SELL', brokerTime: '2026-03-10T14:00:00Z', cash_value: 50 });
    const buy = rr({ key: 'T:b', type: 'BUY', brokerTime: '2026-03-10T09:00:00Z', quantity: 2, settle_value: 10, cash_value: 10 });
    const plan = planIngest(input([sell, buy], {}, { existing: [tx({ source_key: 'id:IBKR:T:s' }, sell)] }));
    expect(plan.rows[1]).toMatchObject({ outcome: 'review', reason: 'ordering_uncertain' });
  });

  it('a same-day holdings row that truly comes after the existing rows is appended', () => {
    const sell = rr({ key: 'T:s', type: 'SELL', brokerTime: '2026-03-10T09:00:00Z' });
    const buy = rr({ key: 'T:b', type: 'BUY', brokerTime: '2026-03-10T14:00:00Z', quantity: 2, settle_value: 10, cash_value: 10 });
    const plan = planIngest(input([sell, buy], {}, { existing: [tx({ source_key: 'id:IBKR:T:s' }, sell)] }));
    expect(plan.rows[1]).toMatchObject({ outcome: 'new' });
  });

  it('insufficient timestamp evidence holds order-sensitive rows instead of guessing', () => {
    // existing same-day SELL not in this report: no broker time to compare against
    const lone = tx({ type: 'SELL', date: '2026-03-10' });
    const p1 = planIngest(input([rr({ key: 'T:b', quantity: 1, settle_value: 5, cash_value: 5 })], {}, { existing: [lone] }));
    expect(p1.rows[0]).toMatchObject({ outcome: 'review', reason: 'ordering_uncertain' });
    // the new row itself has no time of day
    const sell = rr({ key: 'T:s', type: 'SELL' });
    const p2 = planIngest(input([sell, rr({ key: 'T:b', brokerTime: '2026-03-10', quantity: 1, settle_value: 5, cash_value: 5 })], {},
      { existing: [tx({ source_key: 'id:IBKR:T:s' }, sell)] }));
    expect(p2.rows[1]).toMatchObject({ outcome: 'review', reason: 'ordering_uncertain' });
    // no existing rows that day: a new SELL with a time and a new BUY without one are both held
    const p4 = planIngest(input([rr({ key: 'T:x', type: 'SELL', brokerTime: '2026-03-10T09:00:00Z' }),
      rr({ key: 'T:y', brokerTime: null, quantity: 1, settle_value: 5, cash_value: 5 })]));
    expect(p4.rows.map((r) => r.reason)).toEqual(['ordering_uncertain', 'ordering_uncertain']);
    // two new same-day rows with the same time, one a SELL
    const p3 = planIngest(input([rr({ key: 'T:x', type: 'SELL' }), rr({ key: 'T:y', quantity: 1, settle_value: 5, cash_value: 5 })]));
    expect(p3.rows.map((r) => r.reason)).toEqual(['ordering_uncertain', 'ordering_uncertain']);
  });

  it('new rows are inserted in broker-time order, whatever the report order', () => {
    const late = rr({ key: 'T:2', type: 'SELL', brokerTime: '2026-03-10T15:00:00Z' });
    const early = rr({ key: 'T:1', type: 'BUY', brokerTime: '2026-03-10T08:00:00Z' });
    const plan = planIngest(input([late, early]));
    expect(plan.newRows.map((r) => r.source_key)).toEqual(['id:IBKR:T:1', 'id:IBKR:T:2']);
  });

  it('a row on or before a recorded transfer out is held', () => {
    const tot = tx({ type: 'TOT', date: '2026-03-12', hasTransferRecord: true, source_key: 'id:IBKR:T:tot' });
    const plan = planIngest(input([rr({ key: 'T:b', date: '2026-03-12' })], {}, { existing: [tot] }));
    expect(plan.rows[0]).toMatchObject({ outcome: 'review', reason: 'before_recorded_transfer', transactionId: tot.id });
    const after = planIngest(input([rr({ key: 'T:b', date: '2026-03-13' })], {}, { existing: [tot] }));
    expect(after.rows[0].outcome).toBe('new');
  });
});

// ------------------------------------------------------------ idempotence
describe('idempotence', () => {
  const report = (from: number, to: number) => {
    const rows: ReportRow[] = [];
    for (let d = from; d <= to; d += 1) {
      const date = `2026-03-${String(d).padStart(2, '0')}`;
      rows.push(rr({ key: `T:B${d}`, date, brokerTime: `${date}T10:00:00Z` }));
      rows.push(rr({ key: `T:DIV|${date}`, keyKind: 'content', type: 'DIV', date, brokerTime: null }));
      rows.push(rr({ key: `T:DIV|${date}`, keyKind: 'content', type: 'DIV', date, brokerTime: null })); // twin
    }
    return rows;
  };
  const cover = (from: number, to: number) => ({
    from: `2026-03-${String(from).padStart(2, '0')}`, to: `2026-03-${String(to).padStart(2, '0')}`,
    completeThrough: `2026-03-${String(to).padStart(2, '0')}`,
  });

  it('the same report twice gives 0 new rows', () => {
    const first = input(report(6, 12), { coverage: cover(6, 12) });
    const plan1 = planIngest(first);
    expect(plan1.counts.new).toBe(21);
    const second = applyPlan(first, plan1);
    const plan2 = planIngest({ ...second, rows: report(6, 12) });
    expect(plan2.counts).toMatchObject({ new: 0, adopt: 0, already_imported: 21 });
    expect(plan2.status).toBe('ready');
  });

  it('overlapping reports give no duplicates', () => {
    const a = input(report(6, 12), { coverage: cover(6, 12) });
    const afterA = applyPlan(a, planIngest(a));
    const b = { ...afterA, coverage: cover(10, 18), rows: report(10, 18) };
    const planB = planIngest(b);
    expect(planB.counts).toMatchObject({ already_imported: 9, new: 18 });
    const afterB = applyPlan(b, planB);
    const keys = afterB.portfolios[0].existing.map((t) => t.source_key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toHaveLength(3 * 13);
  });

  it('rows adopted once are already imported the next time', () => {
    const r = rr({ key: 'T:1', date: '2026-03-03' });
    const first = input([r], {}, { existing: [tx({}, r)] });
    const plan1 = planIngest(first);
    const plan2 = planIngest(applyPlan(first, plan1));
    expect(outcomes(plan2)).toEqual([['already_imported', null]]);
  });
});

// ------------------------------------------------------------ fingerprint and purity
describe('plan fingerprint and purity', () => {
  const build = () => {
    txSeq = 1000; // identical transaction ids on every build
    const sell = rr({ key: 'T:s', type: 'SELL', brokerTime: '2026-03-10T09:00:00Z' });
    const rows = [
      sell,
      rr({ key: 'T:b', brokerTime: '2026-03-10T14:00:00Z', quantity: 2, settle_value: 10, cash_value: 10 }),
      rr({ key: 'T:X', keyKind: 'content', type: 'DIV' }),
      rr({ key: 'T:X', keyKind: 'content', type: 'DIV', notes: 'twin' }),
      rr({ key: 'T:old', date: '2026-03-03', asset_id: ASSET2 }),
    ];
    const existing = [tx({ source_key: 'id:IBKR:T:s' }, sell), tx({}, rows[4]), tx({ date: '2026-03-02', type: 'DEP', asset_id: CASH })];
    return input(rows, {}, { existing });
  };

  it('is a deterministic SHA-256: same input, same fingerprint', () => {
    const a = planIngest(build());
    const b = planIngest(build());
    expect(a.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(b.fingerprint).toBe(a.fingerprint);
    expect(b).toEqual(a);
  });

  it('does not depend on the order of report rows or existing transactions', () => {
    const base = build();
    const shuffled: PlanInput = {
      ...base,
      rows: [...base.rows].reverse(),
      portfolios: base.portfolios.map((p) => ({ ...p, existing: [...p.existing].reverse() })),
    };
    const a = planIngest(base);
    const b = planIngest(shuffled);
    expect(b.fingerprint).toBe(a.fingerprint);
    expect(b.newRows.map((r) => r.source_key)).toEqual(a.newRows.map((r) => r.source_key));
    expect(b.adoptions).toEqual(a.adoptions);
  });

  it.each([
    ['a new row amount', (i: PlanInput) => { i.rows[1] = { ...i.rows[1], quantity: 3 }; }],
    ['a new row note', (i: PlanInput) => { i.rows[2] = { ...i.rows[2], notes: 'changed' }; }],
    ['an adoption target changing id', (i: PlanInput) => { i.portfolios[0].existing[1] = { ...i.portfolios[0].existing[1], id: 't-other' }; }],
    ['a new existing row making an adoption ambiguous', (i: PlanInput) => { i.portfolios[0].existing.push(tx({}, i.rows[4])); }],
    ['a new same-day existing row changing the order decision', (i: PlanInput) => { i.portfolios[0].existing.push(tx({ type: 'SELL', date: '2026-03-10', id: 't-late' })); }],
    ['the complete-through date', (i: PlanInput) => { i.coverage = { ...i.coverage, completeThrough: '2026-03-09' }; }],
    ['the baseline', (i: PlanInput) => { i.portfolios[0].baseline = '2026-03-04'; }],
    ['an acknowledgement', (i: PlanInput) => { i.portfolios[0].acknowledgedKeys = [EXISTING_ACK_PREFIX + i.portfolios[0].existing[2].id]; }],
  ])('changes when something relevant changes: %s', (_label, mutate) => {
    const before = planIngest(build());
    const changed = build();
    mutate(changed);
    expect(planIngest(changed).fingerprint).not.toBe(before.fingerprint);
  });

  it('does not change for an irrelevant change (a note on an unrelated existing row)', () => {
    const before = planIngest(build());
    const changed = build();
    changed.portfolios[0].existing[0] = { ...changed.portfolios[0].existing[0], notes: 'edited note' };
    expect(planIngest(changed).fingerprint).toBe(before.fingerprint);
  });

  it('never mutates its input', () => {
    const frozen = deepFreeze(build());
    expect(() => planIngest(frozen)).not.toThrow();
  });

  it('imports nothing that can reach the database, network or clock', () => {
    const src = readFileSync(path.resolve(__dirname, '../../src/lib/ingest/plan.ts'), 'utf8');
    const imports = [...src.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
    expect(imports.sort()).toEqual(['@/lib/marketHolidays', 'node:crypto']);
    expect(src).not.toMatch(/Date\.now|new Date\(\)|Math\.random|supabase|fetch\(/);
  });
});

describe('canonicalNumber', () => {
  it.each([
    [1.5, '1.5'], ['1.50', '1.5'], ['001.0', '1'], [0.1 + 0.2, '0.30000000000000004'], [1e-7, '0.0000001'],
    ['-0', '0'], [-12.3400, '-12.34'], ['1e3', '1000'], [null, null], ['', null], ['abc', undefined], [Number.NaN, undefined],
  ])('%s -> %s', (v, want) => {
    expect(canonicalNumber(v as NumLike)).toBe(want);
  });
});
