// IBKR report controls — batch 2c (synthetic data only). Line accounting and
// the exact-decimal FX control (docs/BROKER-INGESTION-DESIGN.md §6, §8, §16).

import { describe, it, expect } from 'vitest';
import { parseIbkrFlexReport, IbkrReportError, type IbkrOutputRow } from '@/lib/ingest/adapters/ibkr';
import {
  checkIbkrControls, decimalFromText, decimalAdd, decimalEquals, decimalToString,
} from '@/lib/ingest/adapters/ibkrControls';
import { ACCOUNTS, ISA, TRD, twoAccounts, trade, cash, fx, xfer, caLeg, type Rows } from './ibkrFixtures';

function run(isa: Rows, trd: Rows = {}) {
  const b = twoAccounts(isa, trd);
  const parsed = parseIbkrFlexReport(b, ACCOUNTS);
  return { b, parsed, controls: () => checkIbkrControls(b, ACCOUNTS, parsed.rows) };
}
function refusal(fn: () => unknown): IbkrReportError {
  try { fn(); } catch (e) { if (e instanceof IbkrReportError) return e; throw e; }
  throw new Error('expected a refusal');
}
const full: Rows = {
  Trades: [trade(), trade({ TradeID: '1002', 'Buy/Sell': 'SELL', Quantity: '-4', NetCash: '50' }),
    trade({ TradeID: '1003', AssetClass: 'CASH', Symbol: 'GBP.USD' })],
  ForexPL: [fx(), fx({ 'RealizedP/L': '0.2' }), fx({ DateTime: '2026-03-03;09:00:00', 'RealizedP/L': '-0.3' })],
  CashTxn: [cash(), cash({ Type: 'Broker Interest Received', Symbol: '', Amount: '1.5', CurrencyPrimary: 'GBP', FXRateToBase: '1' })],
  CA: [caLeg(), caLeg({ Symbol: 'OLDCO', Quantity: '5', TransactionID: '2' })],
};

describe('exact decimals', () => {
  it('parses plain and exponent text exactly and adds in any order', () => {
    expect(decimalToString(decimalFromText('-10.977467'))).toBe('-10.977467');
    expect(decimalToString(decimalFromText('1.5E-3'))).toBe('0.0015');
    expect(decimalToString(decimalFromText('+12'))).toBe('12');
    const parts = ['0.1', '0.2', '-0.3', '5.000001', '-2.5'].map(decimalFromText);
    const fwd = parts.reduce(decimalAdd);
    const back = [...parts].reverse().reduce(decimalAdd);
    expect(decimalEquals(fwd, back)).toBe(true);
    expect(decimalToString(fwd)).toBe('2.500001');
    expect(() => decimalFromText('1,000')).toThrow();
    expect(() => decimalFromText('')).toThrow();
  });
});

describe('line accounting', () => {
  it('accounts for every line of both accounts', () => {
    const r = run(full, { Transfers: [xfer()], CashTxn: [cash({ AccountAlias: TRD })] });
    const c = r.controls();
    expect(c.outputRows).toBe(r.parsed.rows.length);
    const isa = c.accounts.find((a) => a.portfolio === 'IBKR ISA STK')!;
    expect(isa.trades).toEqual({ rows: 2, excludedGbpUsd: 1 });
    expect(isa.cashTransactions.rows).toBe(2);
    expect(isa.corporateActions).toEqual({ actions: 1, splRows: 1 });
    expect(isa.lines).toEqual({ Trades: 3, ForexPL: 3, CashTxn: 2, Transfers: 0, CorporateActions: 2 });
    const trd = c.accounts.find((a) => a.portfolio === 'IBKR TRD STK')!;
    expect(trd.transfers.rows).toBe(1);
    expect(c.dataLines).toBe(3 + 3 + 2 + 2 + 1 + 1);
  });

  it('stops when an output row is missing, duplicated, moved to another account or unexplained', () => {
    const r = run(full, { CashTxn: [cash({ AccountAlias: TRD })] });
    const rows = r.parsed.rows;
    const drop = rows.filter((x) => x.section !== 'Trades' || x.sourceLine !== rows.find((y) => y.section === 'Trades')!.sourceLine);
    expect(refusal(() => checkIbkrControls(r.b, ACCOUNTS, drop)).message).toMatch(/produced no row/);
    const dup = [...rows, { ...rows.find((x) => x.section === 'CashTxn')! }];
    expect(refusal(() => checkIbkrControls(r.b, ACCOUNTS, dup)).message).toMatch(/two output rows/);
    const moved = rows.map((x) => (x.section === 'CashTxn' && x.accountAlias === TRD ? { ...x, accountAlias: ISA, portfolio: 'IBKR ISA STK' } : x));
    expect(refusal(() => checkIbkrControls(r.b, ACCOUNTS, moved)).message).toMatch(/wrong account/);
    const extra: IbkrOutputRow[] = [...rows, { ...rows.find((x) => x.section === 'CashTxn')!, sourceLine: 9999 }];
    expect(refusal(() => checkIbkrControls(r.b, ACCOUNTS, extra)).message).toMatch(/does not correspond/);
    const excludedOut: IbkrOutputRow[] = [...rows, { ...rows.find((x) => x.section === 'Trades')!,
      sourceLine: rows.find((x) => x.section === 'Trades')!.sourceLine! + 2 }];
    expect(refusal(() => checkIbkrControls(r.b, ACCOUNTS, excludedOut)).code).toBe('IBKR.ControlFailed');
  });
});

describe('FX control (exact decimal)', () => {
  it('passes where floating-point totals differ only by summation order', () => {
    // File order: ((0.1 + 0.7) + 0.2) + 0.3 = 1.3; by day: ((0.1 + 0.7) + 0.3) + 0.2 = 1.2999999999999998.
    const r = run({ ForexPL: [fx({ 'RealizedP/L': '0.1' }), fx({ 'RealizedP/L': '0.7' }),
      fx({ DateTime: '2026-03-04;09:00:00', 'RealizedP/L': '0.2' }), fx({ DateTime: '2026-03-02;11:00:00', 'RealizedP/L': '0.3' })] });
    const c = r.controls().accounts[0].forexPl;
    expect(c.floatForexPlTotal).not.toBe(c.floatFxmTotal);
    expect(c.exactTotal).toBe('1.3');
    expect(c.exactFxmTotal).toBe('1.3');
    expect(c).toMatchObject({ events: 4, days: 2, fxmRows: 2, fxmEvents: 4, zeroDays: 0 });
  });

  it('keeps the workbook\'s FXM values: each must equal the file-order sum of its own day', () => {
    const r = run({ ForexPL: [fx({ 'RealizedP/L': '0.1' }), fx({ 'RealizedP/L': '0.2' })] });
    const row = r.parsed.rows.find((x) => x.section === 'FXM')!;
    expect(row.cash_value).toBe(0.1 + 0.2);
    const changed = r.parsed.rows.map((x) => (x === row ? { ...x, cash_value: 0.3, price: 0.3 } : x));
    expect(refusal(() => checkIbkrControls(r.b, ACCOUNTS, changed)).message).toMatch(/not the workbook's sum/);
  });

  it('counts zero-total days and requires them to be exactly zero', () => {
    const r = run({ ForexPL: [fx({ 'RealizedP/L': '0.5' }), fx({ 'RealizedP/L': '-0.5' }), fx({ DateTime: '2026-03-03;09:00:00', 'RealizedP/L': '1' })] });
    expect(r.controls().accounts[0].forexPl).toMatchObject({ events: 3, zeroDays: 1, zeroDayEvents: 2, fxmRows: 1, fxmEvents: 1 });
    // Float sum exactly 0 while the exact sum is 1: the day would vanish silently.
    const lossy = run({ ForexPL: [fx({ 'RealizedP/L': '10000000000000000' }), fx({ 'RealizedP/L': '1' }), fx({ 'RealizedP/L': '-10000000000000000' })] });
    expect(refusal(lossy.controls).message).toMatch(/total 1, but no FX gain\/loss row/);
  });

  it('assigns each event to exactly one account and day', () => {
    const r = run({ ForexPL: [fx()] }, { ForexPL: [fx({ AccountAlias: TRD, 'RealizedP/L': '0.4' })] });
    const rows = r.parsed.rows;
    const isaFxm = rows.find((x) => x.section === 'FXM' && x.accountAlias === ISA)!;
    const wrongDay = rows.map((x) => (x === isaFxm ? { ...x, date_time: '2026-03-09T00:00:00+00:00' } : x));
    expect(refusal(() => checkIbkrControls(r.b, ACCOUNTS, wrongDay)).message).toMatch(/no FX gain\/loss row for 2026-03-02|has no Forex P\/L lines/);
    const wrongPortfolio = rows.map((x) => (x === isaFxm ? { ...x, portfolio: 'IBKR TRD STK' } : x));
    expect(refusal(() => checkIbkrControls(r.b, ACCOUNTS, wrongPortfolio)).message).toMatch(/wrong account or day/);
    const wrongCount = rows.map((x) => (x === isaFxm ? { ...x, notes: 'IBKR realised FX movement (2 events)' } : x));
    expect(refusal(() => checkIbkrControls(r.b, ACCOUNTS, wrongCount)).message).toMatch(/does not count/);
    const missing = rows.filter((x) => x !== isaFxm);
    expect(refusal(() => checkIbkrControls(r.b, ACCOUNTS, missing)).message).toMatch(/no FX gain\/loss row/);
  });

  it('stops on any Forex P/L level other than TRANSACTION', () => {
    const b = twoAccounts({ ForexPL: [fx(), fx({ LevelOfDetail: 'SUMMARY', 'RealizedP/L': '0.1' })] });
    const parsed = parseIbkrFlexReport(b, ACCOUNTS);
    expect(refusal(() => checkIbkrControls(b, ACCOUNTS, parsed.rows)).message).toMatch(/level of detail "SUMMARY"/);
  });
});
