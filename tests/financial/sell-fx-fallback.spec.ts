// SELL FX FALLBACK — no guessed 1:1 rate (C7, FIXED 2026-09-25)
//
// A cross-currency SELL converts the removed native cost into the proceeds
// currency at a rate taken, in order, from:
//   1. |cash_value| / (qty*price - fee)  — fee != 0 and net > 0 (C11)
//   2. |cash_value| / |settle_value|
//   3. |cash_value| / (qty*price - fee)  — settle_value missing
//   4. the row's stored cash_fx_to_portfolio, if > 0
//   5. zero-proceeds disposal only: the holding's acquisition rate
//      base_total_cost / total_cost (before this SELL), when the base ledger is
//      reliable and kept in the proceeds currency
//   6. last resort: 1, with a console.warn
// Only native realised figures use this rate; cash, cost and base-currency
// (Definition B) figures are asserted unchanged. See docs/ACCOUNTING.md §5 and
// §15 item 15.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  applyTransactionToHolding,
  calculateCashBalancesMulti,
  impliedFxFromSellRow,
  impliedFxFromSellRowOrNull,
  type Holding,
  type Txn,
} from '../../src/lib/queries';
import { assetMetaFor, makeHolding, makeTxn } from './helpers';

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

// BUY 10 XYZ @ $100 for £800 (rate 0.8), in a GBP-base portfolio.
const usdBuy = () =>
  makeTxn({ type: 'BUY', asset_id: 'a', quantity: 10, price: 100, fee: 0, settle_value: 1000, settle_ccy: 'USD', cash_value: 800, cash_ccy: 'GBP', cash_fx_to_portfolio: 0.8 });

function replay(currency: 'GBP' | 'USD', txns: Txn[], overrides: Partial<Holding> = {}): Holding {
  const h = makeHolding({ asset_id: 'a', ticker: currency === 'GBP' ? 'FLYB' : 'XYZ', currency, base_currency: 'GBP', ...overrides });
  for (const t of txns) applyTransactionToHolding(h, t);
  return h;
}

describe('impliedFxFromSellRowOrNull — priority order, never a guessed 1', () => {
  const sell = (o: Partial<Txn>) => makeTxn({ type: 'SELL', quantity: 10, price: 120, fee: 0, cash_ccy: 'GBP', settle_ccy: 'USD', ...o });

  it('1. fee != 0 and net > 0: cash / (qty*price - fee)', () => {
    expect(impliedFxFromSellRowOrNull(sell({ fee: 10, cash_value: 952, settle_value: 1210 }))).toBeCloseTo(952 / 1190, 12);
  });
  it('2. fee 0: cash / settle_value (unchanged)', () => {
    expect(impliedFxFromSellRowOrNull(sell({ cash_value: 960, settle_value: 1200.5 }))).toBe(960 / 1200.5);
  });
  it('3. settle_value missing: cash / (qty*price - fee)', () => {
    expect(impliedFxFromSellRowOrNull(sell({ cash_value: 960, settle_value: null }))).toBe(0.8);
  });
  it('4. no usable cash-based rate: the stored cash_fx_to_portfolio, if > 0', () => {
    expect(impliedFxFromSellRowOrNull(sell({ price: 0, cash_value: 0, settle_value: 0, cash_fx_to_portfolio: 0.79 }))).toBe(0.79);
  });
  it.each([
    ['stored rate 0', 0],
    ['stored rate null', null],
    ['stored rate negative', -0.8],
  ])('none usable (%s): null — the row alone gives no rate', (_label, fx) => {
    expect(impliedFxFromSellRowOrNull(sell({ price: 0, cash_value: 0, settle_value: 0, cash_fx_to_portfolio: fx }))).toBeNull();
  });
  it('impliedFxFromSellRow (the number-returning wrapper) still returns 1 when the row gives no rate', () => {
    expect(impliedFxFromSellRow(sell({ price: 0, cash_value: 0, settle_value: 0, cash_fx_to_portfolio: null }))).toBe(1);
  });
});

describe('cross-currency SELL — cases A, B, C', () => {
  it('A. worthless disposal (cash 0, settle 0, stored rate 0): acquisition rate 0.8 → native realised -800 (was -1000); base, cost, cash unchanged', () => {
    const buy = usdBuy();
    const sell = makeTxn({ type: 'SELL', asset_id: 'a', quantity: 10, price: 0, fee: 0, settle_value: 0, settle_ccy: 'USD', cash_value: 0, cash_ccy: 'GBP', cash_fx_to_portfolio: 0 });
    const h = replay('USD', [buy, sell]);
    expect(h.realised_cost).toBeCloseTo(800, 9);
    expect(h.realised_value).toBeCloseTo(-800, 9);
    // Unchanged: a stored rate of 0 makes the base ledger distrust this SELL, as before.
    expect(h.base_realised_value).toBe(0);
    expect(h.base_realised_reliable).toBe(false);
    expect(h.total_cost).toBe(0);
    expect(h.base_total_cost).toBe(0);
    expect(calculateCashBalancesMulti([buy, sell], assetMetaFor({ a: { ticker: 'XYZ', currency: 'USD' } }))).toEqual([{ currency: 'GBP', balance: -800 }]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('B. same disposal with a stored rate of 0.8: the stored rate is used → native realised -800 (was -1000); base -800 unchanged', () => {
    const h = replay('USD', [
      usdBuy(),
      makeTxn({ type: 'SELL', asset_id: 'a', quantity: 10, price: 0, fee: 0, settle_value: 0, settle_ccy: 'USD', cash_value: 0, cash_ccy: 'GBP', cash_fx_to_portfolio: 0.8 }),
    ]);
    expect(h.realised_value).toBeCloseTo(-800, 9);
    expect(h.base_realised_value).toBeCloseTo(-800, 9);
    expect(warn).not.toHaveBeenCalled();
  });

  it('C. cash £960, settle_value missing, fee 0: rate from qty*price → native realised +160 (was -40); base +160 unchanged', () => {
    const buy = usdBuy();
    const sell = makeTxn({ type: 'SELL', asset_id: 'a', quantity: 10, price: 120, fee: 0, settle_value: null, settle_ccy: 'USD', cash_value: 960, cash_ccy: 'GBP', cash_fx_to_portfolio: 0.8 });
    const h = replay('USD', [buy, sell]);
    expect(h.realised_value).toBeCloseTo(160, 9);
    expect(h.base_realised_value).toBeCloseTo(160, 9);
    expect(calculateCashBalancesMulti([buy, sell], assetMetaFor({ a: { ticker: 'XYZ', currency: 'USD' } }))).toEqual([{ currency: 'GBP', balance: 160 }]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('partial zero-proceeds disposal: the acquisition rate is read before the cost is removed', () => {
    const h = replay('USD', [
      usdBuy(),
      makeTxn({ type: 'SELL', asset_id: 'a', quantity: 4, price: 0, fee: 0, settle_value: 0, settle_ccy: 'USD', cash_value: 0, cash_ccy: 'GBP', cash_fx_to_portfolio: 0 }),
    ]);
    expect(h.realised_value).toBeCloseTo(-320, 9); // $400 of cost at 0.8
    expect(h.total_cost).toBeCloseTo(600, 9);
  });
});

describe('the holding-level fallback applies only when it is safe — otherwise 1:1 with a warning', () => {
  const zeroSell = () =>
    makeTxn({ id: 'sell-zero', type: 'SELL', asset_id: 'a', quantity: 10, price: 0, fee: 0, settle_value: 0, settle_ccy: 'USD', cash_value: 0, cash_ccy: 'GBP', cash_fx_to_portfolio: 0 });

  it('unreliable base ledger: no acquisition rate is used; falls back to 1 and warns', () => {
    const h = replay('USD', [usdBuy(), zeroSell()], { base_cost_reliable: false });
    expect(h.realised_value).toBeCloseTo(-1000, 9);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('no FX rate available for USD->GBP SELL sell-zero');
  });

  it('a base cost the BUY could not establish (no usable cash leg) makes the base ledger unreliable → 1 and a warning', () => {
    const h = replay('USD', [
      makeTxn({ type: 'BUY', asset_id: 'a', quantity: 10, price: 100, fee: 0, settle_value: 1000, settle_ccy: 'USD', cash_value: 800, cash_ccy: 'GBP', cash_fx_to_portfolio: null }),
      zeroSell(),
    ]);
    expect(h.realised_value).toBeCloseTo(-1000, 9);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('holding not opted into Definition B (no base_currency): 1 and a warning', () => {
    const h = replay('USD', [usdBuy(), zeroSell()], { base_currency: undefined });
    expect(h.realised_value).toBeCloseTo(-1000, 9);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('base ledger kept in a different currency from the proceeds: 1 and a warning', () => {
    const h = replay('USD', [usdBuy(), zeroSell()], { base_currency: 'EUR' });
    expect(h.realised_value).toBeCloseTo(-1000, 9);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('proceeds > 0 but no rate anywhere (settle missing, fee >= gross, no stored rate): not a zero-proceeds disposal → 1 and a warning', () => {
    const h = replay('USD', [
      usdBuy(),
      makeTxn({ type: 'SELL', asset_id: 'a', quantity: 10, price: 1, fee: 10, settle_value: null, settle_ccy: 'USD', cash_value: 5, cash_ccy: 'GBP', cash_fx_to_portfolio: null }),
    ]);
    expect(h.realised_value).toBeCloseTo(5 - 1000, 9);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('same currency — no conversion, unchanged', () => {
  it('zero-proceeds disposal of a GBP share in a GBP portfolio (the FLYB "Ceased Trading" shape): realised = -cost, no warning', () => {
    const buy = makeTxn({ type: 'BUY', asset_id: 'a', quantity: 1000, price: 0.5, fee: 10, settle_value: 510, settle_ccy: 'GBP', cash_value: 510, cash_ccy: 'GBP', cash_fx_to_portfolio: 1 });
    const sell = makeTxn({ type: 'SELL', asset_id: 'a', quantity: 1000, price: 0, fee: 0, settle_value: 0, settle_ccy: 'GBP', cash_value: 0, cash_ccy: 'GBP', cash_fx_to_portfolio: null });
    const h = replay('GBP', [buy, sell]);
    expect(h.realised_cost).toBe(510);
    expect(h.realised_value).toBe(-510);
    expect(h.base_realised_reliable).toBe(true);
    expect(h.base_realised_value).toBe(-510);
    expect(warn).not.toHaveBeenCalled();
  });
});
