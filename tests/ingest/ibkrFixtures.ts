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

// ------------------------------------------------------------ "HoldingsHub Export v2" (header and trailer records)

/** Synthetic account numbers (no real account): the v2 identity of ISA and TRD. */
export const ISA_NO = 'U1000001';
export const TRD_NO = 'U1000002';
export const ACCOUNTS_V2: IbkrAccount[] = [
  { alias: ISA_NO, portfolio: 'IBKR ISA STK' },
  { alias: TRD_NO, portfolio: 'IBKR TRD STK' },
];
const NUMBER_OF: Record<string, string> = { [ISA]: ISA_NO, [TRD]: TRD_NO };

export type V2Options = {
  from: string; to: string;
  /** "YYYY-MM-DD;HH:MM:SS" (IBKR's time zone). Default: the day after `to`, 09:00:00. */
  generated?: string;
  queryName?: string;
  bofAccount?: string;
  /** IBKR writes no final line break; true adds one. */
  finalLineBreak?: boolean;
};

const V2_SECTION_DEFS: [code: string, name: string, fields: string[], key: keyof Rows][] = [
  ['TRNT', 'Trades; trade date basis', TRADES_FIELDS, 'Trades'],
  ['FXTR', 'Forex P/L Details', FOREXPL_FIELDS, 'ForexPL'],
  ['CORP', 'Corporate Actions', CORPORATE_ACTIONS_FIELDS, 'CA'],
  ['CTRN', 'Cash Transactions', CASHTXN_FIELDS, 'CashTxn'],
  ['TRFR', 'Transfers', TRANSFERS_FIELDS, 'Transfers'],
];

/**
 * One account in the v2 layout: the SAME rows as accountSet(rows), with
 * IBKR's BOA/BOS/EOS/EOA records, the first column called ClientAccountID,
 * and a synthetic alias on a row replaced by its synthetic account number
 * (any other value, e.g. an unknown account, is kept as written).
 */
export function v2AccountSet(account: string, rows: Rows): string[] {
  const out = [q(['BOA', account])];
  for (const [code, name, fields, key] of V2_SECTION_DEFS) {
    const rs = rows[key] ?? [];
    out.push(q(['BOS', code, name]), q(['ClientAccountID', ...fields.slice(1)]));
    for (const r of rs) {
      const first = NUMBER_OF[r.AccountAlias] ?? r.AccountAlias;
      out.push(q([first, ...fields.slice(1).map((f) => r[f] ?? '')]));
    }
    out.push(q(['EOS', code, String(rs.length), '0']));
  }
  out.push(q(['EOA', account]));
  return out;
}

export function v2Lines(sets: { account: string; rows: Rows }[], o: V2Options): string[] {
  const generated = o.generated ?? `${nextDay(o.to)};09:00:00`;
  return [
    q(['BOF', o.bofAccount ?? TRD_NO, o.queryName ?? 'HoldingsHub Export v2', '5', o.from, o.to, generated, '100', '100']),
    ...sets.flatMap((s) => v2AccountSet(s.account, s.rows)),
    q(['EOF']),
  ];
}

export const v2Bytes = (lines: string[], finalLineBreak = false) =>
  Buffer.from(lines.join('\n') + (finalLineBreak ? '\n' : ''), 'utf8');

/** Both synthetic accounts in the v2 layout (an account with no rows is listed with five empty sections, as IBKR does). */
export const twoAccountsV2 = (isa: Rows, trd: Rows, o: V2Options) =>
  v2Bytes(v2Lines([{ account: ISA_NO, rows: isa }, { account: TRD_NO, rows: trd }], o), o.finalLineBreak);

function nextDay(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
