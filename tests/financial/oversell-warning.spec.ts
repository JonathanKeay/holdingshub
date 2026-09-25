// OVERSELL WARNING — a SELL/TOT larger than the shares held (C8, warning added 2026-09-25)
//
// The engine still snaps an oversold holding to zero shares and zero cost
// (docs/ACCOUNTING.md §4, §15 item 16) — that behaviour is unchanged. What
// changed is that it is no longer silent: when an exit's quantity exceeds the
// shares held by more than 1e-6 (the same tolerance as the snap, and as
// transactionDeleteSafety's WOULD_OVERSELL check), applyTransactionToHolding
// logs a console.warn naming the transaction. Float residue at or below 1e-6
// does not warn. No figure changes.
//
// The HITI/XOS fixtures are the real T212 TRD STK DEV rows whose split factors
// were stored truncated (0.06666 for 1-for-15, 0.03333 for 1-for-30) and
// corrected on DEV on 2026-09-25 to 0.0666666667 / 0.0333333333.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { applyTransactionToHolding, type Holding, type Txn } from '../../src/lib/queries';
import { makeHolding, makeTxn } from './helpers';

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const usd = (o: Partial<Txn>) =>
  makeTxn({ asset_id: 'a', fee: 0, cash_ccy: 'GBP', settle_ccy: 'USD', ...o });

const hiti = (splitFactor: number): Txn[] => [
  usd({ type: 'BUY', date: '2021-04-01', quantity: 500, price: 0.679, cash_value: 245.67, settle_value: 339.5, cash_fx_to_portfolio: 0.723623 }),
  usd({ type: 'BUY', date: '2021-05-04', quantity: 500, price: 0.5598, fee: 0.42, cash_value: 202.27, settle_value: 280.32, cash_fx_to_portfolio: 0.721579 }),
  usd({ type: 'BUY', date: '2021-05-06', quantity: 1000, price: 0.5, fee: 0.75, cash_value: 361.21, settle_value: 500.75, cash_fx_to_portfolio: 0.72134 }),
  usd({ type: 'SPL', date: '2021-05-13', quantity: 0, price: 0, settle_value: 0, cash_ccy: null, split_factor: splitFactor }),
  usd({ id: 'hiti-sell', type: 'SELL', date: '2024-11-07', quantity: 133.3333333, price: 2.6, fee: 0.52, cash_value: 268.22, settle_value: 347.18666658, cash_fx_to_portfolio: 0.774865 }),
];

const xos = (splitFactor: number): Txn[] => [
  usd({ type: 'BUY', date: '2021-03-03', quantity: 130, price: 10.56, cash_value: 981.92, settle_value: 1372.8, cash_fx_to_portfolio: 0.715268 }),
  usd({ type: 'SPL', date: '2023-12-01', quantity: 0, price: 0, settle_value: 0, cash_ccy: null, split_factor: splitFactor }),
  usd({ id: 'xos-sell', type: 'SELL', date: '2024-11-07', quantity: 4.33333333, price: 4.25, fee: 0.03, cash_value: 14.17, settle_value: 18.4466666525, cash_fx_to_portfolio: 0.770498 }),
];

function replay(ticker: string, currency: 'GBP' | 'USD', txns: Txn[]): Holding {
  const h = makeHolding({ asset_id: 'a', ticker, currency, base_currency: 'GBP' });
  for (const t of txns) applyTransactionToHolding(h, t);
  return h;
}

const gbp = (o: Partial<Txn>) =>
  makeTxn({ asset_id: 'a', fee: 0, cash_ccy: 'GBP', settle_ccy: 'GBP', cash_fx_to_portfolio: 1, ...o });
const buy10 = () => gbp({ type: 'BUY', quantity: 10, price: 10, cash_value: 100, settle_value: 100 });
const exit = (type: 'SELL' | 'TOT', quantity: number) =>
  gbp({ id: `${type.toLowerCase()}-${quantity}`, type, quantity, price: 12, cash_value: type === 'SELL' ? quantity * 12 : null, settle_value: quantity * 12 });

describe('C8 warning — the truncated-split DEV rows (HITI, XOS)', () => {
  it('HITI as stored (0.06666): warns once, naming the SELL, and is still reset to zero', () => {
    const h = replay('HITI', 'USD', hiti(0.06666));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('SELL hiti-sell of 133.3333333 HITI exceeds the 133.32 shares held');
    expect(h).toMatchObject({ total_shares: 0, total_cost: 0, base_total_cost: 0 });
  });

  it('XOS as stored (0.03333): warns once, naming the SELL', () => {
    replay('XOS', 'USD', xos(0.03333));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('SELL xos-sell of 4.33333333 XOS exceeds the 4.3329 shares held');
  });

  it('corrected factors (0.0666666667, 0.0333333333): the sub-tolerance residue does not warn', () => {
    const h1 = replay('HITI', 'USD', hiti(0.0666666667));
    const h2 = replay('XOS', 'USD', xos(0.0333333333));
    expect(warn).not.toHaveBeenCalled();
    expect(h1.total_shares).toBe(0);
    expect(h2.total_shares).toBe(0);
  });

  it('the warning changes no figure: stored-row results are the pinned C8 values, and the correction moves realised P&L by the investigated amounts', () => {
    const hs = replay('HITI', 'USD', hiti(0.06666));
    const hc = replay('HITI', 'USD', hiti(0.0666666667));
    const xs = replay('XOS', 'USD', xos(0.03333));
    const xc = replay('XOS', 'USD', xos(0.0333333333));

    expect(hs.realised_value).toBeCloseTo(-600.167228, 6);
    expect(hs.base_realised_value).toBeCloseTo(-541.010923, 6);
    expect(xs.realised_value).toBeCloseTo(-1043.907671, 6);
    expect(xs.base_realised_value).toBeCloseTo(-967.848201, 6);

    expect(hc.realised_value! - hs.realised_value!).toBeCloseTo(0.086837, 6);
    expect(hc.base_realised_value! - hs.base_realised_value!).toBeCloseTo(0.080921, 6);
    expect(xc.realised_value! - xs.realised_value!).toBeCloseTo(0.105726, 6);
    expect(xc.base_realised_value! - xs.base_realised_value!).toBeCloseTo(0.098126, 6);
  });
});

describe('C8 warning — boundaries', () => {
  it.each([
    ['exact full close', 'SELL', 10],
    ['partial SELL', 'SELL', 4],
    ['residue below tolerance', 'SELL', 10.0000009],
    ['exact full TOT', 'TOT', 10],
  ] as const)('%s: no warning', (_label, type, qty) => {
    const h = replay('VOD', 'GBP', [buy10(), exit(type, qty)]);
    expect(warn).not.toHaveBeenCalled();
    expect(h.total_shares).toBe(qty >= 10 ? 0 : 6);
  });

  it.each([
    ['SELL beyond tolerance', 'SELL', 10.000002],
    ['SELL of 11 when 10 are held', 'SELL', 11],
    ['TOT of 11 when 10 are held', 'TOT', 11],
  ] as const)('%s: warns, and the holding is still reset to zero shares and cost', (_label, type, qty) => {
    const h = replay('VOD', 'GBP', [buy10(), exit(type, qty)]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain(`${type} ${type.toLowerCase()}-${qty} of ${qty} VOD exceeds the 10 shares held`);
    expect(h).toMatchObject({ total_shares: 0, total_cost: 0 });
  });

  it('a SELL with nothing held (e.g. replayed before its same-day BUY) warns', () => {
    replay('VOD', 'GBP', [exit('SELL', 5)]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('exceeds the 0 shares held');
  });

  it('BUY, SPL and non-exit rows never warn', () => {
    replay('VOD', 'GBP', [
      buy10(),
      gbp({ type: 'SPL', quantity: 0, price: 0, settle_value: 0, split_factor: 2 }),
      gbp({ type: 'FEE', quantity: 0, price: 0, fee: 1, cash_value: 1, settle_value: 1 }),
      gbp({ type: 'OTR', quantity: 0, price: 0, cash_value: -1, settle_value: 0 }),
    ]);
    expect(warn).not.toHaveBeenCalled();
  });
});
