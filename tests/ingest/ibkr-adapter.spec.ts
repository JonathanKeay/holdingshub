// IBKR Flex adapter — batch 2a tests (synthetic data only; no real report,
// no database). The adapter is a port of importers/powerquery/ibkr/ (v5c);
// docs/BROKER-INGESTION-DESIGN.md §1, §2, §4.

import { describe, it, expect } from 'vitest';
import {
  parseIbkrFlexReport, IbkrReportError, parseLine, excelCsvNumberText, textFromIsProven, UnverifiedNumberFormat,
  TRADES_FIELDS, FOREXPL_FIELDS, CASHTXN_FIELDS, TRANSFERS_FIELDS, CORPORATE_ACTIONS_FIELDS,
  type IbkrAccount, type IbkrRow,
} from '@/lib/ingest/adapters/ibkr';

// ------------------------------------------------------------ synthetic fixtures
const ISA = 'SYNTH-ISA';
const TRD = 'SYNTH-TRD';
const ACCOUNTS: IbkrAccount[] = [
  { alias: ISA, portfolio: 'IBKR ISA STK' },
  { alias: TRD, portfolio: 'IBKR TRD STK' },
];

const q = (fields: string[]) => fields.map((f) => `"${f.replace(/"/g, '""')}"`).join(',');

type Rows = Partial<Record<'Trades' | 'ForexPL' | 'CashTxn' | 'Transfers' | 'CA', Record<string, string>[]>>;

function section(fields: string[], rows: Record<string, string>[] = []): string[] {
  return [q(fields), ...rows.map((r) => q(fields.map((f) => r[f] ?? '')))];
}

/** One account's section set, in the order IBKR writes them. */
function accountSet(rows: Rows): string[] {
  return [
    ...section(TRADES_FIELDS, rows.Trades),
    ...section(FOREXPL_FIELDS, rows.ForexPL),
    ...section(CORPORATE_ACTIONS_FIELDS, rows.CA),
    ...section(CASHTXN_FIELDS, rows.CashTxn),
    ...section(TRANSFERS_FIELDS, rows.Transfers),
  ];
}

const bytes = (lines: string[], eol = '\n') => Buffer.from(lines.join(eol) + eol, 'utf8');

function trade(over: Record<string, string> = {}): Record<string, string> {
  return {
    AccountAlias: ISA, Symbol: 'ACME', 'Buy/Sell': 'BUY', DateTime: '2026-03-02;10:15:00', Quantity: '10',
    TradePrice: '12.5', FXRateToBase: '0.8', NetCash: '-126', AssetClass: 'STK', Description: 'ACME CORP',
    TradeID: '1001', IBCommission: '-1', ...over,
  };
}
function cash(over: Record<string, string> = {}): Record<string, string> {
  return {
    AccountAlias: ISA, Symbol: 'ACME', Type: 'Dividends', 'Date/Time': '2026-03-05', Multiplier: '1', Amount: '4.2',
    FXRateToBase: '0.8', CurrencyPrimary: 'USD', AssetClass: 'STK', Description: 'ACME CASH DIVIDEND', TradeID: '', ...over,
  };
}
function fx(over: Record<string, string> = {}): Record<string, string> {
  return {
    AccountAlias: ISA, ReportDate: '2026-03-02', FunctionalCurrency: 'GBP', FXCurrency: 'USD', ActivityDescription: 'x',
    DateTime: '2026-03-02;10:15:00', Quantity: '1', Proceeds: '1', Cost: '1', 'RealizedP/L': '0.1', Code: '', LevelOfDetail: 'TRANSACTION', ...over,
  };
}
function xfer(over: Record<string, string> = {}): Record<string, string> {
  return {
    AccountAlias: TRD, Symbol: 'ACME', Type: 'INTERCOMPANY', DateTime: '2026-04-01;09:00:00', Quantity: '-5',
    PositionAmount: '-60', FXRateToBase: '0.8', CurrencyPrimary: 'USD', AssetClass: 'STK', Description: 'ACME move',
    CashTransfer: '0', Multiplier: '1', PositionAmountInBase: '-48', ...over,
  };
}
function caLeg(over: Record<string, string> = {}): Record<string, string> {
  return {
    AccountAlias: ISA, CurrencyPrimary: 'USD', AssetClass: 'STK', Symbol: 'OLDCO.OLD', Description: 'split', Conid: '1',
    ISIN: '', 'Report Date': '2026-05-04', 'Date/Time': '2026-05-01;20:25:00', ActionDescription: 'RS', Amount: '0',
    Proceeds: '0', Value: '0', Quantity: '-100', CostBasis: '0', FifoPnlRealized: '0', Code: '', Type: 'RS',
    TransactionID: '1', ActionID: '7001', LevelOfDetail: 'DETAIL', ...over,
  };
}

const twoAccounts = (isa: Rows, trd: Rows = {}) => bytes([...accountSet(isa), ...accountSet(trd)]);
const parse = (b: Uint8Array, accounts = ACCOUNTS) => parseIbkrFlexReport(b, accounts);

function refusal(fn: () => unknown): IbkrReportError {
  try { fn(); } catch (e) { if (e instanceof IbkrReportError) return e; throw e; }
  throw new Error('expected the report to be refused');
}

const byKey = (rows: IbkrRow[], key: string) => rows.filter((r) => r.key === key);

// ------------------------------------------------------------ transformations

describe('Trades', () => {
  it('maps BUY/SELL with absolute values and cash_value = |NetCash × FXRateToBase|', () => {
    const { rows } = parse(twoAccounts({
      Trades: [trade(), trade({ 'Buy/Sell': 'SELL', Quantity: '-4', TradePrice: '13.1', NetCash: '51.4', IBCommission: '-0.99', TradeID: '1002', DateTime: '2026-03-03;11:00:00' })],
    }));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      portfolio: 'IBKR ISA STK', ticker: 'ACME', transaction_type: 'BUY', date_time: '2026-03-02T10:15:00+00:00',
      quantity: 10, price: 12.5, fee: 1, fxrate: 0.8, cash_value: Math.abs(-126 * 0.8),
      notes: 'ACME | ACME CORP : TID-1001', keyKind: 'id', key: 'trade:1001', brokerTime: '2026-03-02T10:15:00+00:00',
    });
    expect(rows[1]).toMatchObject({ transaction_type: 'SELL', quantity: 4, price: 13.1, fee: 0.99, cash_value: Math.abs(51.4 * 0.8) });
  });

  it('computes in floating point exactly as the workbook expression (no rounding)', () => {
    const { rows } = parse(twoAccounts({ Trades: [trade({ NetCash: '-1234.5678', FXRateToBase: '0.79123' })] }));
    expect(rows[0].cash_value).toBe(Math.abs(-1234.5678 * 0.79123));
  });

  it('excludes only AssetClass CASH with Symbol GBP.USD; other currency trades are kept', () => {
    const { rows, controls } = parse(twoAccounts({
      Trades: [
        trade({ AssetClass: 'CASH', Symbol: 'GBP.USD', TradeID: '2001' }),
        trade({ AssetClass: 'CASH', Symbol: 'EUR.GBP', TradeID: '2002' }),
        trade({ AssetClass: 'STK', Symbol: 'GBP.USD', TradeID: '2003' }),
      ],
    }));
    expect(rows.map((r) => r.key)).toEqual(['trade:2002', 'trade:2003']);
    expect(controls.excludedGbpUsdTrades).toBe(1);
  });
});

describe('Cash Transactions', () => {
  it('maps each supported type as the workbook does', () => {
    const { rows } = parse(twoAccounts({
      CashTxn: [
        cash({ Type: 'Broker Interest Received', Symbol: '', Amount: '2.5', FXRateToBase: '1', 'Date/Time': '2026-03-01' }),
        cash({ Type: 'Dividends', Amount: '4.2', 'Date/Time': '2026-03-02' }),
        cash({ Type: 'Withholding Tax', Amount: '-0.63', 'Date/Time': '2026-03-03' }),
        cash({ Type: 'Other Fees', Symbol: '--', Amount: '-3', FXRateToBase: '1', 'Date/Time': '2026-03-04' }),
        cash({ Type: 'Deposits/Withdrawals', Symbol: '', Amount: '500', FXRateToBase: '1', 'Date/Time': '2026-03-05' }),
        cash({ Type: 'Deposits/Withdrawals', Symbol: '', Amount: '-200', FXRateToBase: '1', 'Date/Time': '2026-03-06' }),
        cash({ Type: 'Deposits/Withdrawals', Symbol: '', Amount: '0', FXRateToBase: '1', 'Date/Time': '2026-03-07' }),
      ],
    }));
    expect(rows.map((r) => [r.transaction_type, r.ticker, r.price, r.cash_value])).toEqual([
      ['INT', 'CASH.GBP', 2.5, 2.5],
      ['DIV', 'ACME', 4.2, 4.2 * 0.8],
      ['OTR', 'ACME', -0.63, -0.63 * 0.8],
      ['OTR', 'CASH.GBP', -3, -3],
      ['DEP', 'CASH.GBP', 500, 500],
      ['WIT', 'CASH.GBP', 200, 200],
      ['WIT', 'CASH.GBP', 0, 0], // amount 0 is not > 0, so WIT, as in the workbook
    ]);
    expect(rows.every((r) => r.quantity === 1 && r.fee === 0 && r.keyKind === 'content')).toBe(true);
    expect(rows[0].date_time).toBe('2026-03-01T00:00:00+00:00');
    expect(rows[0].brokerTime).toBeNull(); // a date alone is not ordering evidence
    expect(rows[3].notes).toBe('CASH.GBP | ACME CASH DIVIDEND : TID-');
  });

  it('builds content keys without Description, from canonical amounts', () => {
    const a = parse(twoAccounts({ CashTxn: [cash({ Description: 'OLD TEXT', Amount: '4.20' })] })).rows[0];
    const b = parse(twoAccounts({ CashTxn: [cash({ Description: 'NEW TEXT', Amount: '4.2' })] })).rows[0];
    expect(a.key).toBe(b.key);
    const c = parse(twoAccounts({ CashTxn: [cash({ Amount: '4.21' })] })).rows[0];
    expect(c.key).not.toBe(a.key);
  });

  it('keeps genuinely identical cash rows as separate rows with the same content key (the planner numbers them)', () => {
    const { rows } = parse(twoAccounts({ CashTxn: [cash(), cash()] }));
    expect(rows).toHaveLength(2);
    expect(rows[0].key).toBe(rows[1].key);
  });

  it('gives the same keys for the same rows in an overlapping report', () => {
    const jan = cash({ 'Date/Time': '2026-01-10', Amount: '1.1' });
    const feb = cash({ 'Date/Time': '2026-02-10', Amount: '2.2' });
    const mar = cash({ 'Date/Time': '2026-03-10', Amount: '3.3' });
    const r1 = parse(twoAccounts({ CashTxn: [jan, feb] })).rows;
    const r2 = parse(twoAccounts({ CashTxn: [feb, mar, jan] })).rows;
    expect(byKey(r2, r1[0].key)).toHaveLength(1);
    expect(byKey(r2, r1[1].key)).toHaveLength(1);
  });
});

describe('Transfers', () => {
  it('maps INTERCOMPANY / ISA_UK by quantity sign, price = |PositionAmount| / quantity, no cash value', () => {
    const { rows } = parse(twoAccounts({}, {
      Transfers: [xfer(), xfer({ Type: 'ISA_UK', Quantity: '3', PositionAmount: '45', DateTime: '2026-04-02;09:00:00' })],
    }));
    expect(rows[0]).toMatchObject({ portfolio: 'IBKR TRD STK', ticker: 'ACME', transaction_type: 'TOT', quantity: 5, price: 12, fee: 0, fxrate: 0.8, cash_value: null, notes: 'ACME | ACME move' });
    expect(rows[1]).toMatchObject({ transaction_type: 'TIN', quantity: 3, price: 15 });
  });

  it('a zero quantity gives price 0 without reading PositionAmount (as in the workbook)', () => {
    const { rows } = parse(twoAccounts({}, { Transfers: [xfer({ Quantity: '0', PositionAmount: '' })] }));
    expect(rows[0]).toMatchObject({ transaction_type: 'TOT', quantity: 0, price: 0 });
  });

  it('maps INTERNAL by CashTransfer sign to CASH.GBP', () => {
    const { rows } = parse(twoAccounts({}, { Transfers: [xfer({ Type: 'INTERNAL', CashTransfer: '-250', FXRateToBase: '1' })] }));
    expect(rows[0]).toMatchObject({ ticker: 'CASH.GBP', transaction_type: 'TOT', quantity: 1, price: 250, cash_value: 250, notes: 'CASH.GBP | ACME move' });
  });
});

describe('Corporate Actions', () => {
  const legs = [caLeg(), caLeg({ Symbol: 'OLDCO', Quantity: '10', TransactionID: '2' })];

  it('turns a 2-leg RS event into one SPL row and renames the old ticker on other rows; notes keep the raw symbol', () => {
    const { rows } = parse(twoAccounts({
      CA: legs,
      Trades: [trade({ Symbol: 'OLDCO.OLD', TradeID: '3001' })],
    }));
    const spl = rows.find((r) => r.transaction_type === 'SPL')!;
    expect(spl).toMatchObject({
      ticker: 'OLDCO', date_time: '2026-05-04T00:00:00+00:00', quantity: 0.1, price: 0, fee: 0, fxrate: null, cash_value: null,
      notes: 'OLDCO | IBKR Corporate Action Split : ActionID 7001, OLDCO.OLD -100 -> OLDCO 10', keyKind: 'id', key: 'action:7001',
    });
    const t = rows.find((r) => r.key === 'trade:3001')!;
    expect(t.ticker).toBe('OLDCO');
    expect(t.notes).toBe('OLDCO.OLD | ACME CORP : TID-3001');
  });

  it('applies the rename once, without chaining', () => {
    const { rows } = parse(twoAccounts({
      CA: [...legs,
        caLeg({ Symbol: 'OLDCO', Quantity: '-10', ActionID: '7002', 'Report Date': '2026-06-01' }),
        caLeg({ Symbol: 'NEWCO', Quantity: '5', ActionID: '7002', 'Report Date': '2026-06-01', TransactionID: '3' })],
      Trades: [trade({ Symbol: 'OLDCO.OLD', TradeID: '3001' })],
    }));
    // OLDCO.OLD -> OLDCO (not further to NEWCO); the first SPL's ticker OLDCO -> NEWCO.
    expect(rows.find((r) => r.key === 'trade:3001')!.ticker).toBe('OLDCO');
    expect(rows.find((r) => r.key === 'action:7001')!.ticker).toBe('NEWCO');
  });

  it('refuses unsupported types and shapes', () => {
    expect(refusal(() => parse(twoAccounts({ CA: [caLeg({ Type: 'SO' })] }))).code).toBe('IBKR.UnsupportedCorporateActionType');
    expect(refusal(() => parse(twoAccounts({ CA: [caLeg()] }))).code).toBe('IBKR.CorporateActionGroupShape');
    expect(refusal(() => parse(twoAccounts({ CA: [...legs, caLeg({ TransactionID: '9' })] }))).code).toBe('IBKR.CorporateActionGroupShape');
    expect(refusal(() => parse(twoAccounts({ CA: [legs[0], { ...legs[1], 'Report Date': '2026-05-05' }] }))).code).toBe('IBKR.CorporateActionGroupMismatch');
    expect(refusal(() => parse(twoAccounts({ CA: [legs[0], { ...legs[1], Quantity: '-10' }] }))).code).toBe('IBKR.CorporateActionGroupSign');
  });

  it('refuses an old ticker mapping to two different new tickers', () => {
    const e = refusal(() => parse(twoAccounts({
      CA: [...legs, caLeg({ ActionID: '7003' }), caLeg({ Symbol: 'OTHER', Quantity: '10', ActionID: '7003', TransactionID: '4' })],
    })));
    expect(e.code).toBe('IBKR.AmbiguousCorporateActionMapping');
  });
});

describe('FXM daily', () => {
  it('sums TRANSACTION-level RealizedP/L per account and calendar date, omitting exact-zero days', () => {
    const { rows, controls } = parse(twoAccounts({
      ForexPL: [
        fx({ 'RealizedP/L': '0.1' }),
        fx({ 'RealizedP/L': '0.2', DateTime: '2026-03-02;15:00:00' }),
        fx({ 'RealizedP/L': '99', LevelOfDetail: 'SUMMARY' }),
        fx({ 'RealizedP/L': '1.5', DateTime: '2026-03-03;09:00:00' }),
        fx({ 'RealizedP/L': '-1.5', DateTime: '2026-03-03;10:00:00' }),
        fx({ 'RealizedP/L': '0', DateTime: '2026-03-04' }), // date-only row is accepted
      ],
    }, { ForexPL: [fx({ AccountAlias: TRD, 'RealizedP/L': '-0.7' })] }));
    expect(rows.map((r) => [r.portfolio, r.date_time, r.cash_value, r.notes])).toEqual([
      ['IBKR ISA STK', '2026-03-02T00:00:00+00:00', 0.1 + 0.2, 'IBKR realised FX movement (2 events)'],
      ['IBKR TRD STK', '2026-03-02T00:00:00+00:00', -0.7, 'IBKR realised FX movement (1 events)'],
    ]);
    expect(rows[0]).toMatchObject({ ticker: 'CASH.GBP', transaction_type: 'FXM', quantity: 1, price: 0.1 + 0.2, fee: 0, fxrate: null, key: 'fxm|2026-03-02', brokerTime: null });
    expect(controls.forexPlTransactionRows).toBe(6); // the SUMMARY row is not counted
    expect(controls.fxmTotal['IBKR ISA STK']).toBe(0.1 + 0.2);
  });
});

describe('ordering', () => {
  it('sorts by date_time then portfolio, keeping input order for ties', () => {
    const { rows } = parse(twoAccounts({
      Trades: [trade({ DateTime: '2026-03-03;10:00:00', TradeID: '1' }), trade({ DateTime: '2026-03-02;10:00:00', TradeID: '2' })],
      CashTxn: [cash({ 'Date/Time': '2026-03-02' }), cash({ 'Date/Time': '2026-03-02', Amount: '5' })],
      ForexPL: [fx({ DateTime: '2026-03-02;09:00:00' })],
    }, { Trades: [trade({ AccountAlias: TRD, DateTime: '2026-03-02;10:00:00', TradeID: '3' })] }));
    expect(rows.map((r) => `${r.date_time.slice(0, 19)} ${r.portfolio.slice(5, 8)} ${r.transaction_type}`)).toEqual([
      '2026-03-02T00:00:00 ISA DIV',
      '2026-03-02T00:00:00 ISA DIV',
      '2026-03-02T00:00:00 ISA FXM', // FXM rows are appended after the main rows, so they follow same-key ties
      '2026-03-02T10:00:00 ISA BUY',
      '2026-03-02T10:00:00 TRD BUY',
      '2026-03-03T10:00:00 ISA BUY',
    ]);
  });
});

// ------------------------------------------------------------ reading and structure

describe('reading', () => {
  it('parses quoted fields, doubled quotes, unquoted and empty fields', () => {
    expect(parseLine('"a","b ""x"" c",d,,"",e', 1)).toEqual(['a', 'b "x" c', 'd', '', '', 'e']);
    expect(parseLine('a,', 1)).toEqual(['a', '']);
    expect(parseLine('', 1)).toEqual([]);
  });

  it('accepts CRLF line endings and a leading byte-order mark with identical results', () => {
    const lines = accountSet({ Trades: [trade()] }).concat(accountSet({}));
    const lf = parse(bytes(lines));
    expect(parse(bytes(lines, '\r\n')).rows).toEqual(lf.rows);
    expect(parse(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), bytes(lines)])).rows).toEqual(lf.rows);
  });

  it('does not change its input', () => {
    const b = twoAccounts({ Trades: [trade()] });
    const copy = Buffer.from(b);
    const accounts = structuredClone(ACCOUNTS);
    parse(b, accounts);
    expect(Buffer.compare(b, copy)).toBe(0);
    expect(accounts).toEqual(ACCOUNTS);
  });

  it('gives the 10 columns as Excel writes them', () => {
    const { rows } = parse(twoAccounts({}, { Transfers: [xfer()] }));
    expect(rows[0].csv).toEqual(['IBKR TRD STK', 'ACME', 'TOT', '2026-04-01T09:00:00+00:00', '5', '12', '0', '0.8', '', 'ACME | ACME move']);
  });
});

describe('refusals (nothing is returned)', () => {
  const good = accountSet({ Trades: [trade()] });
  const cases: [string, () => Uint8Array, string][] = [
    ['empty file', () => Buffer.alloc(0), 'IBKR.EmptyReport'],
    ['no final line break (cut off)', () => Buffer.from([...good, ...accountSet({})].join('\n')), 'IBKR.TruncatedReport'],
    ['invalid UTF-8', () => Buffer.concat([bytes(good), Buffer.from([0xff, 0x0a])]), 'IBKR.InvalidEncoding'],
    ['no recognised sections', () => bytes(['"a","b"']), 'IBKR.NoSectionsFound'],
    ['content before the first header', () => bytes(['"Statement","x"', ...good, ...accountSet({})]), 'IBKR.UnrecognisedLeadingContent'],
    ['row of the wrong width', () => bytes([...good.slice(0, 2), '"x","y"', ...good.slice(2), ...accountSet({})]), 'IBKR.MalformedSection'],
    ['blank line inside a section', () => bytes([...good.slice(0, 2), '', ...good.slice(2), ...accountSet({})]), 'IBKR.MalformedSection'],
    ['trailing blank line', () => bytes([...good, ...accountSet({}), '']), 'IBKR.MalformedSection'],
    ['row cut off mid-field', () => bytes([...accountSet({}), ...good.slice(0, 1), good[1].slice(0, 30)]), 'IBKR.MalformedLine'],
    ['unknown account (output row)', () => twoAccounts({ Trades: [trade({ AccountAlias: 'OTHER' })] }), 'IBKR.UnknownAccount'],
    ['unknown account (non-output Forex row)', () => twoAccounts({ ForexPL: [fx({ AccountAlias: 'OTHER', LevelOfDetail: 'SUMMARY' })] }), 'IBKR.UnknownAccount'],
    ['unknown Buy/Sell', () => twoAccounts({ Trades: [trade({ 'Buy/Sell': 'BUY (Ca.)' })] }), 'IBKR.UnknownTradeType'],
    ['trade without TradeID', () => twoAccounts({ Trades: [trade({ TradeID: '' })] }), 'IBKR.MissingTradeID'],
    ['unknown cash type', () => twoAccounts({ CashTxn: [cash({ Type: 'Commission Adjustments' })] }), 'IBKR.UnknownCashTxnType'],
    ['unknown transfer type', () => twoAccounts({}, { Transfers: [xfer({ Type: 'FOP' })] }), 'IBKR.UnknownTransferType'],
    ['blank number', () => twoAccounts({ Trades: [trade({ NetCash: '' })] }), 'IBKR.InvalidNumber'],
    ['number with thousands separator', () => twoAccounts({ CashTxn: [cash({ Amount: '1,200.5' })] }), 'IBKR.InvalidNumber'],
    ['invalid date', () => twoAccounts({ Trades: [trade({ DateTime: '2026-02-30;10:00:00' })] }), 'IBKR.InvalidDate'],
    ['unexpected date shape', () => twoAccounts({ CashTxn: [cash({ 'Date/Time': '20260305' })] }), 'IBKR.InvalidDate'],
    ['section missing from an account set', () => bytes([...section(TRADES_FIELDS, [trade()]), ...section(CASHTXN_FIELDS), ...accountSet({})]), 'IBKR.IncompleteSectionSet'],
    ['two accounts in one set', () => bytes([...accountSet({ Trades: [trade(), trade({ AccountAlias: TRD, TradeID: '9' })] }), ...accountSet({})]), 'IBKR.MixedAccountsInSectionSet'],
    ['one account in two sets', () => twoAccounts({ Trades: [trade()] }, { Trades: [trade({ TradeID: '9' })] }), 'IBKR.DuplicateAccountSectionSet'],
  ];
  for (const [name, make, code] of cases) {
    it(name, () => expect(refusal(() => parse(make())).code).toBe(code));
  }

  it('refuses an empty or duplicated account map', () => {
    expect(refusal(() => parse(twoAccounts({}), [])).code).toBe('IBKR.NoAccounts');
    expect(refusal(() => parse(twoAccounts({}), [ACCOUNTS[0], { ...ACCOUNTS[0], portfolio: 'X' }])).code).toBe('IBKR.InvalidAccountMap');
  });
});

describe('completeness is never inferred from structure', () => {
  it('a single-account report lists the other mapped account as not observed', () => {
    const { structure } = parse(bytes(accountSet({ Trades: [trade()] })));
    expect(structure.sectionSets).toHaveLength(1);
    expect(structure.aliasesObserved).toEqual([ISA]);
    expect(structure.expectedAliasesNotObserved).toEqual([TRD]);
  });

  it('an empty section set does not count as the missing account being present', () => {
    const { structure } = parse(twoAccounts({ Trades: [trade()] }, {}));
    expect(structure.sectionSets.map((s) => s.alias)).toEqual([ISA, null]);
    expect(structure.expectedAliasesNotObserved).toEqual([TRD]);
  });

  it('both accounts with rows are observed', () => {
    const { structure } = parse(twoAccounts({ Trades: [trade()] }, { Transfers: [xfer()] }));
    expect(structure.expectedAliasesNotObserved).toEqual([]);
  });
});

// ------------------------------------------------------------ Excel's CSV number text
// Rule approved 2026-12-16 from the real 2026 workbook output and the
// synthetic edge-case workbook run. The expected texts below are the texts
// Excel actually wrote for these synthetic values. Anything Excel writes in
// scientific notation, and anything not proven, must stop.

describe('Excel CSV number text', () => {
  const asExcelWrote: [number | null, string][] = [
    [null, ''],
    [0, '0'],
    [-0, '0'],
    [1.5, '1.5'],
    [2.5, '2.5'],
    [0.1, '0.1'],
    [0.1 * 3, '0.3'], // 15 significant digits first: floating-point residue disappears
    [0.07 * 100, '7'],
    [-0.1 * 3, '-0.3'],
    // shortened to 11 characters, minus sign not counted
    [-1.23456789, '-1.23456789'],
    [-1.234567891, '-1.234567891'],
    [-12.34567891, '-12.34567891'],
    [-123.456789123, '-123.4567891'],
    [-12345.678912, '-12345.67891'],
    [-0.123456789, '-0.123456789'],
    [-0.000123456789, '-0.000123457'],
    [-9.9999999999, '-10'],
    [-1234567.891, '-1234567.891'],
    [-1234.5678 * 0.79123, '-976.8270804'],
    // small numbers in ordinary notation
    [0.0001, '0.0001'],
    [0.00001, '0.00001'],
    [-0.00001, '-0.00001'],
    [0.000012345, '0.000012345'],
    [0.0000001, '0.0000001'],
    [0.000123456789012, '0.000123457'],
    [0.0123456789012, '0.012345679'],
    [0.123456789012, '0.123456789'],
    [0.00099999999999, '0.001'],
    // large numbers in ordinary notation
    [100000, '100000'],
    [123456.789, '123456.789'],
    [1234567.891234, '1234567.891'],
    [12345678901, '12345678901'],
    [99999.999999, '100000'],
    // shortening at 1 and 2 integer digits, carries, more than 15 digits
    [1.23456789012, '1.23456789'],
    [12.3456789012, '12.3456789'],
    [9.99999999999, '10'],
    [33.33333333333333, '33.33333333'],
    [100 / 3, '33.33333333'],
    [1 / 3, '0.333333333'],
    [1.2345678901234567, '1.23456789'],
    // exactly half-way: up, away from zero
    [123.45678905, '123.4567891'],
    [123.45678915, '123.4567892'],
    [123.45678925, '123.4567893'],
    [123.45678935, '123.4567894'],
    [1234.5678905, '1234.567891'],
    [12345.678905, '12345.67891'],
    [1.2345678905, '1.234567891'],
    [0.1234567895, '0.12345679'],
    [-123.45678905, '-123.4567891'],
  ];
  for (const [v, text] of asExcelWrote) it(`${v} -> "${text}"`, () => expect(excelCsvNumberText(v)).toBe(text));

  const stops: [number, string][] = [
    [123456789012, 'scientific_large'], // Excel: 1.23457E+11
    [99999999999.5, 'unproven_shortening'], // Excel: 1E+11; shortening at 11 integer digits is unproven, so it stops first
    [1234567890123456, 'scientific_large'], // Excel: 1.23457E+15
    [1e-10, 'scientific_small'], // Excel: 1E-10
    [5.551115123125783e-17, 'scientific_small'], // Excel: 5.55112E-17
    [0.00000001, 'scientific_small'], // 7 leading zeros: beyond the proven 6
    [0.0000012345678, 'unproven_shortening'], // shortening with 5 leading zeros
    [12345678.123, 'unproven_shortening'], // shortening with 8 integer digits
    [Infinity, 'not_finite'],
    [NaN, 'not_finite'],
  ];
  for (const [v, reason] of stops) {
    it(`${v} stops (${reason})`, () => {
      try { excelCsvNumberText(v); } catch (e) {
        expect(e).toBeInstanceOf(UnverifiedNumberFormat);
        expect((e as UnverifiedNumberFormat).reason).toBe(reason);
        return;
      }
      throw new Error('expected a stop');
    });
  }

  it('Text.From in split notes: proven range only', () => {
    for (const n of [0, -3, 1, -7.5, 2.25, 1234567.891, 0.0001]) expect(textFromIsProven(n)).toBe(true);
    for (const n of [-0.000012345, 1e15, 0.1 * 3, NaN]) expect(textFromIsProven(n)).toBe(false);
  });

  it('an unsupported value stops the whole report with the field, value, reason and fallback', () => {
    const e = refusal(() => parse(twoAccounts({ Trades: [trade({ NetCash: '-150000000000', FXRateToBase: '1' })] })));
    expect(e.code).toBe('IBKR.UnsupportedValue');
    expect(e.message).toMatch(/field cash_value, value 150000000000/);
    expect(e.message).toMatch(/scientific notation/);
    expect(e.message).toMatch(/nothing from this report was imported/);
    expect(e.message).toMatch(/Excel workbook and HoldingsHub CSV import/);
    expect(e.line).toBe(2);
  });

  it('a near-zero FX day stops the report and is named as such (never silently dropped)', () => {
    const e = refusal(() => parse(twoAccounts({
      ForexPL: [fx({ 'RealizedP/L': '0.1' }), fx({ 'RealizedP/L': '0.2' }), fx({ 'RealizedP/L': '-0.3' })],
    })));
    expect(e.code).toBe('IBKR.UnsupportedValue');
    expect(e.message).toMatch(/FXM row for 2026-03-02/);
    expect(e.message).toMatch(/near-zero FX movement row/);
  });

  it('a split note with an unproven number stops the report', () => {
    const e = refusal(() => parse(twoAccounts({
      CA: [caLeg({ Quantity: '-0.000012345' }), caLeg({ Symbol: 'OLDCO', Quantity: '1', TransactionID: '2' })],
    })));
    expect(e.code).toBe('IBKR.UnsupportedValue');
    expect(e.message).toMatch(/field notes, value -0.000012345/);
  });

  it('keeps the calculated values unchanged alongside the written text', () => {
    const { rows } = parse(twoAccounts({ Trades: [trade({ NetCash: '-1234.5678', FXRateToBase: '0.79123' })] }));
    expect(rows[0].cash_value).toBe(Math.abs(-1234.5678 * 0.79123));
    expect(rows[0].csv[8]).toBe('976.8270804');
  });
});
