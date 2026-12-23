// Synthetic "HoldingsHub Control" reports and reconciliation scenarios for the
// Step 2 tests (no real report, no real account number). Same layout as the
// genuine control report observed in Step 0.

import { CRTT_FIELDS, POST_FIELDS, FXPO_FIELDS } from '@/lib/ingest/adapters/ibkrControlReport';
import { ISA_NO, TRD_NO, twoAccountsV2, trade, cash, fx, type Rows } from './ibkrFixtures';

const q = (fields: string[]) => fields.map((f) => `"${f.replace(/"/g, '""')}"`).join(',');

export type CtlCash = { ccy: string; start: string; end: string; fxt?: string };
export type CtlPos = { symbol: string; currency: string; quantity: string; side?: string };
export type CtlFx = { currency: string; quantity: string; costBasis: string; close: string; value: string; unrealized: string };
export type CtlAccount = { account: string; base: { start: string; end: string; fxt?: string }; cash: CtlCash[]; positions: CtlPos[]; fx: CtlFx[]; functional?: string };
export type CtlOptions = { date: string; generated?: string; queryName?: string; finalLineBreak?: boolean };

export function controlLines(accounts: CtlAccount[], o: CtlOptions): string[] {
  const D = o.date;
  const out = [q(['BOF', accounts[accounts.length - 1]?.account ?? TRD_NO, o.queryName ?? 'HoldingsHub Control', '3', D, D, o.generated ?? '2026-04-01;09:00:10', '100', '100'])];
  for (const a of accounts) {
    out.push(q(['BOA', a.account]));
    const crtt = [
      [a.account, 'BASE_SUMMARY', 'BaseCurrency', D, D, a.base.start, a.base.fxt ?? '0', a.base.end, a.base.end],
      ...a.cash.map((c) => [a.account, c.ccy, 'Currency', D, D, c.start, c.fxt ?? '0', c.end, c.end]),
    ];
    out.push(q(['BOS', 'CRTT', 'Cash Report; trade date basis']), q(CRTT_FIELDS), ...crtt.map(q), q(['EOS', 'CRTT', String(crtt.length), '0']));
    const post = a.positions.map((p) => [a.account, p.currency, p.currency === 'GBP' ? '1' : '0.8', 'STK', p.symbol, `${p.symbol} INC`, '1', '', 'NASDAQ', '1', D, p.quantity, '1', p.quantity, '1', p.quantity, '0', p.side ?? (p.quantity.startsWith('-') ? 'Short' : 'Long'), 'SUMMARY']);
    out.push(q(['BOS', 'POST', 'Position; trade date basis']), q(POST_FIELDS), ...post.map(q), q(['EOS', 'POST', String(post.length), '0']));
    const fxRows = a.fx.map((f) => [a.account, 'CASH', D, a.functional ?? 'GBP', f.currency, f.quantity, '0', f.costBasis, f.close, f.value, f.unrealized, 'SUMMARY']);
    out.push(q(['BOS', 'FXPO', 'FX Balances']), q(FXPO_FIELDS), ...fxRows.map(q), q(['EOS', 'FXPO', String(fxRows.length), '0']));
    out.push(q(['EOA', a.account]));
  }
  out.push(q(['EOF']));
  return out;
}

export const controlBytes = (accounts: CtlAccount[], o: CtlOptions) =>
  Buffer.from(controlLines(accounts, o).join('\n') + (o.finalLineBreak ? '\n' : ''), 'utf8');

// ------------------------------------------------------------ the standard scenario
//
// D = 2026-03-31 (a Tuesday), anchor 2026-03-30, reports generated 2026-04-01
// 09:00 New York time, now 2026-04-01 15:00 UTC.
//
// TRD (GBP base, holds USD): start of D GBP 10, USD 200. On D: an ACME
//   dividend of 4.20 USD and a BUY of 10 ACME for 126 USD. End: GBP 10,
//   USD 78.2. FX Balances: 78.2 USD, cost basis 60, close 0.8, value 62.56,
//   unrealised 2.56. Base ending cash 10 + 78.2 x 0.8 = 72.56.
//   Part 2 target: 10 + 60 = 70 (HoldingsHub 70).
// ISA (GBP only): start of D GBP 500. On D: a 12.50 USD dividend and its
//   conversion to 10 GBP (GBP.USD, 10 at 1.25). End: GBP 510, no USD.

export const D = '2026-03-31';
export const NOW = new Date('2026-04-01T15:00:00Z');
export const ANCHOR_DATE = '2026-03-30';
export const PISA = '00000000-0000-0000-0000-0000000000b1';
export const PTRD = '00000000-0000-0000-0000-0000000000b2';
export const ACME = '00000000-0000-0000-0000-0000000000c2';
export const POLB = '00000000-0000-0000-0000-0000000000c3';

export const V2_ROWS = (): { isa: Rows; trd: Rows } => ({
  isa: {
    CashTxn: [cash({ AccountAlias: 'SYNTH-ISA', Type: 'Dividends', 'Date/Time': `${D};20:20:00`, Amount: '12.5', FXRateToBase: '0.8', CurrencyPrimary: 'USD', Description: 'ACME CASH DIVIDEND' })],
    Trades: [trade({ AccountAlias: 'SYNTH-ISA', Symbol: 'GBP.USD', AssetClass: 'CASH', 'Buy/Sell': 'BUY', DateTime: `${D};17:00:00`, Quantity: '10', TradePrice: '1.25', FXRateToBase: '0.8', NetCash: '0', IBCommission: '0', TradeID: '2001', Description: 'GBP.USD' })],
    ForexPL: [fx({ AccountAlias: 'SYNTH-ISA', ReportDate: D, DateTime: `${D};20:20:00`, ActivityDescription: 'ACME CASH DIVIDEND', Quantity: '12.5', Proceeds: '10', Cost: '-10', 'RealizedP/L': '0', Code: 'O' })],
  },
  trd: {
    CashTxn: [cash({ AccountAlias: 'SYNTH-TRD', Type: 'Dividends', 'Date/Time': `${D};20:20:00`, Amount: '4.2', FXRateToBase: '0.8', CurrencyPrimary: 'USD', Description: 'ACME CASH DIVIDEND' })],
    Trades: [trade({ AccountAlias: 'SYNTH-TRD', DateTime: `${D};10:15:00`, Quantity: '10', TradePrice: '12.5', FXRateToBase: '0.8', NetCash: '-126', IBCommission: '-1', TradeID: '1001' })],
    ForexPL: [fx({ AccountAlias: 'SYNTH-TRD', ReportDate: D, DateTime: `${D};20:20:00`, ActivityDescription: 'ACME CASH DIVIDEND', Quantity: '4.2', Proceeds: '3.36', Cost: '-3.36', 'RealizedP/L': '0', Code: 'O' })],
  },
});

export const v2Report = (rows = V2_ROWS(), from = '2026-03-01', to = D, generated?: string) =>
  twoAccountsV2(rows.isa, rows.trd, { from, to, ...(generated ? { generated } : {}) });

export const CONTROL_ACCOUNTS = (): CtlAccount[] => [
  { account: ISA_NO, base: { start: '500', end: '510' }, cash: [{ ccy: 'GBP', start: '500', end: '510' }], positions: [{ symbol: 'POLB', currency: 'GBP', quantity: '1000' }], fx: [] },
  { account: TRD_NO, base: { start: '170', end: '72.56', fxt: '0' }, cash: [{ ccy: 'GBP', start: '10', end: '10' }, { ccy: 'USD', start: '200', end: '78.2' }],
    positions: [{ symbol: 'ACME', currency: 'USD', quantity: '10' }],
    fx: [{ currency: 'GBP', quantity: '10', costBasis: '-10', close: '1', value: '10', unrealized: '0' },
      { currency: 'USD', quantity: '78.2', costBasis: '-60', close: '0.8', value: '62.56', unrealized: '2.56' }] },
];

/**
 * The standard control report with a MATERIAL FX Balances quantity discrepancy
 * on TRD USD: quantity 78.21 against Cash Report 78.2 (discrepancy 0.01, base
 * effect -0.008 at close 0.8, half a penny or more), IBKR's own figures kept
 * consistent (value 62.568, unrealised 2.568).
 */
export const MATERIAL_FX_ACCOUNTS = (): CtlAccount[] => {
  const a = CONTROL_ACCOUNTS();
  const t = a[1];
  t.fx[1] = { ...t.fx[1], quantity: '78.21', value: '62.568', unrealized: '2.568' };
  return a;
};

export const ANCHOR = () => ({ date: ANCHOR_DATE, source: 'synthetic', balances: { [PISA]: { GBP: '500' }, [PTRD]: { GBP: '10', USD: '200' } } });

export const FIGURES = () => ({
  [PISA]: { engineCash: [{ currency: 'GBP', balance: 510 }], exactCash: { GBP: '510' }, holdings: [{ ticker: 'POLB.L', assetId: POLB, currency: 'GBP', quantity: '1000' }] },
  [PTRD]: { engineCash: [{ currency: 'GBP', balance: 70 }], exactCash: { GBP: '70' }, holdings: [{ ticker: 'ACME', assetId: ACME, currency: 'USD', quantity: '10' }] },
});

export const RECON_ACCOUNTS = [
  { portfolioId: PISA, portfolio: 'IBKR ISA STK', account: ISA_NO, baseCurrency: 'GBP' },
  { portfolioId: PTRD, portfolio: 'IBKR TRD STK', account: TRD_NO, baseCurrency: 'GBP' },
];

export const ASSETS = [
  { id: ACME, ticker: 'ACME', currency: 'USD', resolved_ticker: null },
  { id: POLB, ticker: 'POLB.L', currency: 'GBP', resolved_ticker: null },
];

export const NO_ITEMS = { cash: [], cashItemsCompleteThrough: '2026-02-28', fxQuantity: [] };
