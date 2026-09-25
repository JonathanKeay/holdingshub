// SELL FEES — realised P&L (C11, FIXED 2026-09-25)
//
// A SELL's cash_value is net proceeds (qty*price - fee). The native realised
// calculation now matches it with the net native amount:
//   1. impliedFxFromSellRow = |cash_value| / (qty*price - fee) when the row
//      has a non-zero fee and that net amount is positive; otherwise the
//      previous |cash_value| / |settle_value| (then 1) fallback is unchanged;
//   2. a SELL with no cash_value takes its proceeds as qty*price - fee in the
//      asset currency, not settle_value (qty*price + fee).
// Cash, cost and base-currency (Definition B) figures do not use either rule
// and are asserted unchanged here. See docs/ACCOUNTING.md §5 and §15 item 15.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  applyTransactionToHolding,
  calculateCashBalancesMulti,
  getPortfoliosWithHoldingsAndCash,
  impliedFxFromSellRow,
  type Holding,
  type Txn,
} from '../../src/lib/queries';
import { createFakeSupabase, type FakeRow } from './fakeSupabase';
import { assetMetaFor, makeHolding, makeTxn } from './helpers';

function replay(currency: 'GBP' | 'USD', txns: Txn[]): Holding {
  const h = makeHolding({ asset_id: 'a', ticker: currency === 'GBP' ? 'VOD.L' : 'AAPL', currency, base_currency: 'GBP' });
  for (const t of txns) applyTransactionToHolding(h, t);
  return h;
}

// Cross-currency fixtures: USD asset, GBP portfolio, true rate 0.8.
const usdBuy = (quantity: number, price: number, fee: number) =>
  makeTxn({
    type: 'BUY', asset_id: 'a', quantity, price, fee,
    settle_value: quantity * price + fee, settle_ccy: 'USD',
    cash_value: (quantity * price + fee) * 0.8, cash_ccy: 'GBP', cash_fx_to_portfolio: 0.8,
  });
const usdSell = (quantity: number, price: number, fee: number) =>
  makeTxn({
    type: 'SELL', asset_id: 'a', quantity, price, fee,
    settle_value: quantity * price + fee, settle_ccy: 'USD',
    cash_value: (quantity * price - fee) * 0.8, cash_ccy: 'GBP',
    cash_fx_to_portfolio: ((quantity * price - fee) * 0.8) / (quantity * price + fee),
  });

describe('impliedFxFromSellRow — C11 net basis', () => {
  it('fee > 0: |cash_value| / (qty*price - fee), recovering the true rate', () => {
    expect(impliedFxFromSellRow(usdSell(10, 150, 10))).toBeCloseTo(0.8, 12); // 1192 / 1490
  });

  it('fee = 0: unchanged — still |cash_value| / |settle_value|, even when settle_value differs from qty*price', () => {
    const t = makeTxn({ type: 'SELL', quantity: 10, price: 150, fee: 0, settle_value: 1500.5, cash_value: 1200 });
    expect(impliedFxFromSellRow(t)).toBe(1200 / 1500.5);
  });

  it.each([
    ['fee equal to gross', 15],
    ['fee greater than gross', 25],
  ])('%s: the net amount is not positive, so the existing cash/settle fallback is used (no rate is invented)', (_label, fee) => {
    const t = makeTxn({ type: 'SELL', quantity: 10, price: 1.5, fee, settle_value: 15 + fee, cash_value: 2 });
    expect(impliedFxFromSellRow(t)).toBe(2 / (15 + fee));
  });

  it('fee >= gross and no usable cash/settle: falls back to 1, exactly as before', () => {
    const t = makeTxn({ type: 'SELL', quantity: 10, price: 1, fee: 20, settle_value: null, cash_value: null });
    expect(impliedFxFromSellRow(t)).toBe(1);
  });
});

describe('SELL with a fee — native realised corrected, cash/cost/base unchanged', () => {
  it('same-currency SELL with a fee: realised = net proceeds - cost (no conversion; unchanged by the fix)', () => {
    const buy = makeTxn({ type: 'BUY', asset_id: 'a', quantity: 100, price: 10, fee: 5, settle_value: 1005, settle_ccy: 'GBP', cash_value: 1005, cash_ccy: 'GBP', cash_fx_to_portfolio: 1 });
    const sell = makeTxn({ type: 'SELL', asset_id: 'a', quantity: 100, price: 12, fee: 5, settle_value: 1205, settle_ccy: 'GBP', cash_value: 1195, cash_ccy: 'GBP', cash_fx_to_portfolio: 1195 / 1205 });
    const h = replay('GBP', [buy, sell]);
    expect(h.realised_value).toBeCloseTo(190, 9);
    expect(h.base_realised_value).toBeCloseTo(190, 9);
    expect(calculateCashBalancesMulti([buy, sell], assetMetaFor({ a: { ticker: 'VOD.L', currency: 'GBP' } }))).toEqual([{ currency: 'GBP', balance: 190 }]);
  });

  it('cross-currency SELL with a fee: native realised corrected (76.80, was 79.80); base realised, cost and cash unchanged', () => {
    const buy = usdBuy(10, 150, 2); // $1,502 = £1,201.60
    const sell = usdSell(10, 160, 2); // net $1,598 = £1,278.40
    const h = replay('USD', [buy, sell]);
    expect(h.realised_cost).toBeCloseTo(1502 * 0.8, 9); // was 1502 * 1278.4/1602
    expect(h.realised_value).toBeCloseTo(76.8, 9);
    // Base (Definition B) figures come from cash_value only: 1278.40 - 1201.60.
    expect(h.base_realised_value).toBeCloseTo(76.8, 9);
    expect(h.total_cost).toBe(0);
    expect(h.base_total_cost).toBe(0);
    expect(calculateCashBalancesMulti([buy, sell], assetMetaFor({ a: { ticker: 'AAPL', currency: 'USD' } }))).toEqual([{ currency: 'GBP', balance: 76.8 }]);
  });

  it('cross-currency SELL with a relatively large fee: native realised corrected from -318.86 to -776.00, matching base', () => {
    const buy = usdBuy(1000, 1, 0); // $1,000 = £800
    const sell = usdSell(1000, 0.05, 20); // gross $50, fee $20, net $30 = £24
    const h = replay('USD', [buy, sell]);
    const before = 24 - 1000 * (24 / 70); // the pre-fix figure, for the record
    expect(before).toBeCloseTo(-318.857, 3);
    expect(h.realised_value).toBeCloseTo(-776, 9);
    expect(h.base_realised_value).toBeCloseTo(-776, 9);
  });

  it('partial cross-currency SELL: remaining native and base cost are unaffected by the fix', () => {
    const h = replay('USD', [usdBuy(10, 150, 2), usdSell(4, 160, 2)]);
    expect(h.total_shares).toBe(6);
    expect(h.total_cost).toBeCloseTo(1502 * 0.6, 6);
    expect(h.base_total_cost).toBeCloseTo(1201.6 * 0.6, 6);
    expect(h.realised_cost).toBeCloseTo(1502 * 0.4 * 0.8, 9); // native cost out at the corrected rate
  });

  it('fee = 0 cross-currency SELL: identical to the previous behaviour', () => {
    const h = replay('USD', [usdBuy(10, 150, 0), usdSell(10, 160, 0)]);
    expect(h.realised_value).toBeCloseTo(1280 - 1500 * 0.8, 9); // 80.00
    expect(h.base_realised_value).toBeCloseTo(80, 9);
  });
});

describe('SELL with no cash_value — proceeds fall back to qty*price - fee', () => {
  it('same currency: realised = (qty*price - fee) - cost = 190 (was 200 from settle_value)', () => {
    const h = replay('GBP', [
      makeTxn({ type: 'BUY', asset_id: 'a', quantity: 100, price: 10, fee: 5, settle_value: 1005, settle_ccy: 'GBP', cash_value: 1005, cash_ccy: 'GBP', cash_fx_to_portfolio: 1 }),
      makeTxn({ type: 'SELL', asset_id: 'a', quantity: 100, price: 12, fee: 5, settle_value: 1205, settle_ccy: 'GBP', cash_value: null, cash_ccy: null }),
    ]);
    expect(h.realised_proceeds).toBeCloseTo(1195, 9);
    expect(h.realised_value).toBeCloseTo(190, 9);
    // No cash leg: the base ledger cannot trust this disposal (unchanged).
    expect(h.base_realised_reliable).toBe(false);
  });

  it('cross currency: proceeds are qty*price - fee in the ASSET currency, with no conversion', () => {
    const h = replay('USD', [
      usdBuy(10, 100, 0),
      makeTxn({ type: 'SELL', asset_id: 'a', quantity: 10, price: 150, fee: 10, settle_value: 1510, settle_ccy: 'USD', cash_value: null, cash_ccy: null }),
    ]);
    expect(h.realised_proceeds).toBeCloseTo(1490, 9);
    expect(h.realised_value).toBeCloseTo(490, 9);
  });

  it('fee >= gross: proceeds floor at 0 rather than going negative', () => {
    const h = replay('GBP', [
      makeTxn({ type: 'BUY', asset_id: 'a', quantity: 10, price: 1, fee: 0, settle_value: 10, settle_ccy: 'GBP', cash_value: 10, cash_ccy: 'GBP', cash_fx_to_portfolio: 1 }),
      makeTxn({ type: 'SELL', asset_id: 'a', quantity: 10, price: 1, fee: 12, settle_value: 22, settle_ccy: 'GBP', cash_value: null, cash_ccy: null }),
    ]);
    expect(h.realised_proceeds).toBe(0);
    expect(h.realised_value).toBeCloseTo(-10, 9);
  });

  it('DIV with no cash_value still uses settle_value (only SELL changed)', () => {
    const h = replay('GBP', [makeTxn({ type: 'DIV', asset_id: 'a', quantity: 1, price: 5, fee: 0, settle_value: 7, settle_ccy: 'GBP', cash_value: null })]);
    expect(h.realised_value).toBe(7);
  });
});

describe('portfolio totals via getPortfoliosWithHoldingsAndCash — only the native realised figure moves', () => {
  const ASSETS: FakeRow[] = [
    { id: 'a-aapl', ticker: 'AAPL', name: 'Apple', currency: 'USD', logo_url: null, status: 'active' },
    { id: 'a-cash-gbp', ticker: 'CASH.GBP', name: 'Cash GBP', currency: 'GBP', logo_url: null, status: 'active' },
  ];

  beforeEach(() => {
    vi.stubGlobal('fetch', () => {
      throw new Error('network access is not allowed in this test');
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('cash, remaining native/base cost and base realised equal their pre-fix values; native realised is corrected', async () => {
    const t = (o: Partial<Txn>) => makeTxn({ portfolio_id: 'p1', ...o });
    const transactions = [
      t({ asset_id: 'a-cash-gbp', type: 'DEP', date: '2024-01-01', cash_value: 5000, cash_ccy: 'GBP' }),
      t({ ...usdBuy(10, 150, 2), portfolio_id: 'p1', asset_id: 'a-aapl', date: '2024-01-02' }),
      t({ ...usdSell(4, 160, 2), portfolio_id: 'p1', asset_id: 'a-aapl', date: '2024-02-01' }),
    ];
    const fake = createFakeSupabase({ portfolios: [{ id: 'p1', name: 'ISA', base_currency: 'GBP' }], assets: ASSETS, transactions, transfers: [] });
    const [p] = await getPortfoliosWithHoldingsAndCash(fake.client);
    const aapl = p.holdings.find((h) => h.ticker === 'AAPL')!;

    // Unchanged by the fix (hand-computed; none of these read impliedFxFromSellRow):
    expect(p.cash_balances).toEqual([{ currency: 'GBP', balance: 5000 - 1201.6 + 510.4 }]); // 4308.80
    expect(aapl.total_cost).toBeCloseTo(901.2, 6);
    expect(aapl.base_total_cost).toBeCloseTo(720.96, 6);
    expect(aapl.base_realised_value).toBeCloseTo(510.4 - 480.64, 6); // 29.76

    // Corrected: native cost out converted at 510.4 / 638 = 0.8, not 510.4 / 642.
    expect(aapl.realised_value).toBeCloseTo(510.4 - 600.8 * 0.8, 6); // 29.76 (was 510.4 - 600.8 * 510.4/642 ≈ 32.74)
  });
});
