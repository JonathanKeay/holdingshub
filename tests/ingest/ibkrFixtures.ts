// Synthetic IBKR Flex report builders for the batch 2c tests (no real report,
// no account identifiers). Same shapes as the batch 2a adapter tests.

import {
  TRADES_FIELDS, FOREXPL_FIELDS, CASHTXN_FIELDS, TRANSFERS_FIELDS, CORPORATE_ACTIONS_FIELDS,
  type IbkrAccount,
} from '@/lib/ingest/adapters/ibkr';

export const ISA = 'SYNTH-ISA';
export const TRD = 'SYNTH-TRD';
export const ACCOUNTS: IbkrAccount[] = [
  { alias: ISA, portfolio: 'IBKR ISA STK' },
  { alias: TRD, portfolio: 'IBKR TRD STK' },
];

const q = (fields: string[]) => fields.map((f) => `"${f.replace(/"/g, '""')}"`).join(',');

export type Rows = Partial<Record<'Trades' | 'ForexPL' | 'CashTxn' | 'Transfers' | 'CA', Record<string, string>[]>>;

function section(fields: string[], rows: Record<string, string>[] = []): string[] {
  return [q(fields), ...rows.map((r) => q(fields.map((f) => r[f] ?? '')))];
}

/** One account's section set, in the order IBKR writes them. */
export function accountSet(rows: Rows): string[] {
  return [
    ...section(TRADES_FIELDS, rows.Trades),
    ...section(FOREXPL_FIELDS, rows.ForexPL),
    ...section(CORPORATE_ACTIONS_FIELDS, rows.CA),
    ...section(CASHTXN_FIELDS, rows.CashTxn),
    ...section(TRANSFERS_FIELDS, rows.Transfers),
  ];
}

export const bytes = (lines: string[], eol = '\n') => Buffer.from(lines.join(eol) + eol, 'utf8');
export const twoAccounts = (isa: Rows, trd: Rows = {}) => bytes([...accountSet(isa), ...accountSet(trd)]);

export function trade(over: Record<string, string> = {}): Record<string, string> {
  return {
    AccountAlias: ISA, Symbol: 'ACME', 'Buy/Sell': 'BUY', DateTime: '2026-03-02;10:15:00', Quantity: '10',
    TradePrice: '12.5', FXRateToBase: '0.8', NetCash: '-126', AssetClass: 'STK', Description: 'ACME CORP',
    TradeID: '1001', IBCommission: '-1', ...over,
  };
}
export function cash(over: Record<string, string> = {}): Record<string, string> {
  return {
    AccountAlias: ISA, Symbol: 'ACME', Type: 'Dividends', 'Date/Time': '2026-03-05', Multiplier: '1', Amount: '4.2',
    FXRateToBase: '0.8', CurrencyPrimary: 'USD', AssetClass: 'STK', Description: 'ACME CASH DIVIDEND', TradeID: '', ...over,
  };
}
export function fx(over: Record<string, string> = {}): Record<string, string> {
  return {
    AccountAlias: ISA, ReportDate: '2026-03-02', FunctionalCurrency: 'GBP', FXCurrency: 'USD', ActivityDescription: 'x',
    DateTime: '2026-03-02;10:15:00', Quantity: '1', Proceeds: '1', Cost: '1', 'RealizedP/L': '0.1', Code: '', LevelOfDetail: 'TRANSACTION', ...over,
  };
}
export function xfer(over: Record<string, string> = {}): Record<string, string> {
  return {
    AccountAlias: TRD, Symbol: 'ACME', Type: 'INTERCOMPANY', DateTime: '2026-04-01;09:00:00', Quantity: '-5',
    PositionAmount: '-60', FXRateToBase: '0.8', CurrencyPrimary: 'USD', AssetClass: 'STK', Description: 'ACME move',
    CashTransfer: '0', Multiplier: '1', PositionAmountInBase: '-48', ...over,
  };
}
export function caLeg(over: Record<string, string> = {}): Record<string, string> {
  return {
    AccountAlias: ISA, CurrencyPrimary: 'USD', AssetClass: 'STK', Symbol: 'OLDCO.OLD', Description: 'split', Conid: '1',
    ISIN: '', 'Report Date': '2026-05-04', 'Date/Time': '2026-05-01;20:25:00', ActionDescription: 'RS', Amount: '0',
    Proceeds: '0', Value: '0', Quantity: '-100', CostBasis: '0', FifoPnlRealized: '0', Code: '', Type: 'RS',
    TransactionID: '1', ActionID: '7001', LevelOfDetail: 'DETAIL', ...over,
  };
}
