// IBKR adapter: the "HoldingsHub Export v2" layout (header and trailer
// records, account numbers). Synthetic data only; no real report or account.
// docs/BROKER-INGESTION-DESIGN.md §4, §5, §16.

import { describe, it, expect } from 'vitest';
import {
  parseIbkrFlexReport, readIbkrReport, ibkrReportFormatOf, isIbkrV2HeaderLine, isIbkrSectionHeaderLine,
  IbkrReportError, TRADES_FIELDS, type IbkrOutputRow,
} from '@/lib/ingest/adapters/ibkr';
import { checkIbkrControls } from '@/lib/ingest/adapters/ibkrControls';
import {
  ACCOUNTS, ACCOUNTS_V2, ISA, TRD, ISA_NO, TRD_NO, twoAccounts, twoAccountsV2, v2Lines, v2Bytes,
  trade, cash, fx, xfer, caLeg, type Rows,
} from './ibkrFixtures';

const PERIOD = { from: '2026-03-01', to: '2026-03-31' };

function refusal(fn: () => unknown): IbkrReportError {
  try { fn(); } catch (e) { if (e instanceof IbkrReportError) return e; throw e; }
  throw new Error('expected the report to be refused');
}

/** Everything about a row except which account label it carried. */
const sig = (r: IbkrOutputRow) => JSON.stringify([r.csv, r.portfolio, r.key, r.keyKind, r.brokerTime, r.section, r.transaction_type, r.date_time,
  r.quantity, r.price, r.fee, r.fxrate, r.cash_value, r.notes, r.noteNumbers ?? null]);

// Fixtures covering every section and transformation (as the batch 2a adapter tests).
const FIXTURES: [string, Rows, Rows][] = [
  ['trades, FX, cash in both accounts', {
    Trades: [trade(), trade({ TradeID: '1002', 'Buy/Sell': 'SELL', Quantity: '-4', NetCash: '49', DateTime: '2026-03-03;11:00:00' }),
      trade({ TradeID: '1003', AssetClass: 'CASH', Symbol: 'GBP.USD' })],
    ForexPL: [fx(), fx({ 'RealizedP/L': '0.2' }), fx({ DateTime: '2026-03-04;09:00:00', ReportDate: '2026-03-04', 'RealizedP/L': '-0.05' })],
    CashTxn: [cash(), cash({ Type: 'Broker Interest Received', Symbol: '', Amount: '1.5', CurrencyPrimary: 'GBP', FXRateToBase: '1' })],
  }, {
    CashTxn: [cash({ AccountAlias: TRD, Type: 'Broker Interest Received', Symbol: '', Amount: '2.5', CurrencyPrimary: 'GBP', FXRateToBase: '1' })],
    ForexPL: [fx({ AccountAlias: TRD, 'RealizedP/L': '-0.4' })],
  }],
  ['transfers and a corporate action', {
    CA: [caLeg(), caLeg({ Symbol: 'NEWCO', Quantity: '10', TransactionID: '2' })],
  }, {
    Transfers: [xfer(), xfer({ Quantity: '5', PositionAmount: '60', PositionAmountInBase: '48', DateTime: '2026-03-20;09:00:00' })],
  }],
  ['one account without activity', { Trades: [trade()] }, {}],
  ['no activity at all', {}, {}],
];

describe('v2 layout: the same rows as the original layout', () => {
  for (const [name, isa, trd] of FIXTURES) {
    it(`${name}: identical rows, keys, order and controls`, () => {
      const plain = twoAccounts(isa, trd);
      const v2 = twoAccountsV2(isa, trd, PERIOD);
      const a = parseIbkrFlexReport(plain, ACCOUNTS);
      const b = parseIbkrFlexReport(v2, ACCOUNTS_V2);
      expect(b.rows.map(sig)).toEqual(a.rows.map(sig));
      expect(b.structure.format).toBe('v2');
      expect(a.structure.format).toBe('original');
      const ca = checkIbkrControls(plain, ACCOUNTS, a.rows);
      const cb = checkIbkrControls(v2, ACCOUNTS_V2, b.rows);
      expect(cb).toEqual(ca);
      // Each row carries its account number in v2, its alias in the original.
      const numberOf: Record<string, string> = { [ISA]: ISA_NO, [TRD]: TRD_NO };
      expect(b.rows.map((r) => r.accountAlias)).toEqual(a.rows.map((r) => numberOf[r.accountAlias]));
    });
  }

  it('a final line break is optional (IBKR writes none)', () => {
    const isa: Rows = { Trades: [trade()] };
    const without = parseIbkrFlexReport(twoAccountsV2(isa, {}, PERIOD), ACCOUNTS_V2);
    const withBreak = parseIbkrFlexReport(twoAccountsV2(isa, {}, { ...PERIOD, finalLineBreak: true }), ACCOUNTS_V2);
    expect(withBreak.rows.map(sig)).toEqual(without.rows.map(sig));
    expect(parseIbkrFlexReport(Buffer.from(v2Lines([{ account: ISA_NO, rows: isa }, { account: TRD_NO, rows: {} }], PERIOD).join('\r\n')), ACCOUNTS_V2).rows.map(sig))
      .toEqual(without.rows.map(sig));
  });

  it('keeps real file line numbers for each row', () => {
    const lines = v2Lines([{ account: ISA_NO, rows: { Trades: [trade()] } }, { account: TRD_NO, rows: {} }], PERIOD);
    const r = parseIbkrFlexReport(v2Bytes(lines), ACCOUNTS_V2).rows.find((x) => x.section === 'Trades')!;
    expect(lines[r.sourceLine! - 1]).toContain('"1001"');
  });
});

describe('v2 layout: header, accounts and structure', () => {
  it('returns the header and every listed account, including one with only empty sections', () => {
    const p = parseIbkrFlexReport(twoAccountsV2({ Trades: [trade()] }, {}, { ...PERIOD, generated: '2026-04-01;14:20:28' }), ACCOUNTS_V2);
    expect(p.structure.v2!.header).toEqual({
      account: TRD_NO, queryName: 'HoldingsHub Export v2', from: '2026-03-01', to: '2026-03-31', generated: '2026-04-01;14:20:28',
      unexplained: ['5', '100', '100'],
    });
    expect(p.structure.v2!.accounts.map((a) => a.account)).toEqual([ISA_NO, TRD_NO]);
    expect(Object.values(p.structure.v2!.accounts[1].sections).every((s) => s.rows === 0)).toBe(true);
    expect(p.structure.v2!.accounts[0].sections.Trades).toEqual({ rows: 1, eosTotal: '0' });
    // The empty set is attributed to its listed account; row-based fields keep their meaning.
    expect(p.structure.sectionSets.map((s) => s.alias)).toEqual([ISA_NO, TRD_NO]);
    expect(p.structure.aliasesObserved).toEqual([ISA_NO]);
    expect(p.structure.expectedAliasesNotObserved).toEqual([TRD_NO]);
  });

  it('every listed account must be mapped, even with only empty sections', () => {
    const b = v2Bytes(v2Lines([{ account: ISA_NO, rows: { Trades: [trade()] } }, { account: TRD_NO, rows: {} }, { account: 'U1999999', rows: {} }], PERIOD));
    const e = refusal(() => parseIbkrFlexReport(b, ACCOUNTS_V2));
    expect(e.code).toBe('IBKR.UnknownAccount');
  });

  it('an alias-based v2 report (alias display on) reads only with an alias map', () => {
    const lines = v2Lines([{ account: ISA, rows: {} }, { account: TRD, rows: {} }], PERIOD);
    expect(refusal(() => parseIbkrFlexReport(v2Bytes(lines), ACCOUNTS_V2)).code).toBe('IBKR.UnknownAccount');
    expect(parseIbkrFlexReport(v2Bytes(lines), ACCOUNTS).structure.v2!.accounts.map((a) => a.account)).toEqual([ISA, TRD]);
  });

  it('recognises the format from the first line', () => {
    const v2 = twoAccountsV2({}, {}, PERIOD);
    expect(ibkrReportFormatOf(v2)).toBe('v2');
    expect(ibkrReportFormatOf(twoAccounts({}, {}))).toBe('original');
    expect(ibkrReportFormatOf(Buffer.from('portfolio,ticker\n'))).toBeNull();
    expect(ibkrReportFormatOf(Buffer.from([0xff, 0xfe]))).toBeNull();
    expect(ibkrReportFormatOf(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), v2]))).toBe('v2');
    expect(isIbkrV2HeaderLine('"BOF","U1","q"')).toBe(true);
    expect(isIbkrV2HeaderLine('"BOF')).toBe(false);
    expect(isIbkrV2HeaderLine('"BOA","U1"')).toBe(false);
    expect(isIbkrSectionHeaderLine('"BOF","U1"')).toBe(false);
    expect(readIbkrReport(v2).format).toBe('v2');
  });
});

describe('v2 layout: completeness (refused whole, nothing returned)', () => {
  const full = () => v2Lines([
    { account: ISA_NO, rows: { Trades: [trade(), trade({ TradeID: '1002' })], ForexPL: [fx()], CashTxn: [cash()] } },
    { account: TRD_NO, rows: { CashTxn: [cash({ AccountAlias: TRD, Type: 'Broker Interest Received', Symbol: '', Amount: '1.5', CurrencyPrimary: 'GBP', FXRateToBase: '1' })] } },
  ], PERIOD);

  it('accepts the complete report', () => {
    expect(parseIbkrFlexReport(v2Bytes(full()), ACCOUNTS_V2).rows.length).toBeGreaterThan(0);
  });

  it('refuses the report cut at EVERY line boundary, with or without a line break there', () => {
    const lines = full();
    for (let k = 1; k < lines.length; k++) {
      for (const tail of ['', '\n']) {
        const b = Buffer.from(lines.slice(0, k).join('\n') + tail, 'utf8');
        expect(() => parseIbkrFlexReport(b, ACCOUNTS_V2), `cut after line ${k}${tail ? ' + line break' : ''}`).toThrow(IbkrReportError);
      }
    }
  });

  it('refuses the report cut at EVERY byte (mid-line cuts included)', () => {
    const b = v2Bytes(full());
    for (let n = 1; n < b.length; n++) {
      expect(() => parseIbkrFlexReport(b.subarray(0, n), ACCOUNTS_V2), `cut at byte ${n}`).toThrow(IbkrReportError);
    }
  });

  it('a cut inside the last section of the last account is refused (the risk the original layout cannot detect)', () => {
    const lines = full();
    const lastRow = lines.findIndex((l) => l.startsWith('"U1000002"'));
    expect(lastRow).toBeGreaterThan(0);
    const e = refusal(() => parseIbkrFlexReport(v2Bytes(lines.slice(0, lastRow + 1)), ACCOUNTS_V2));
    expect(e.code).toBe('IBKR.TruncatedReport');
  });

  const edit = (f: (l: string[]) => string[]) => () => parseIbkrFlexReport(v2Bytes(f(full())), ACCOUNTS_V2);
  const idx = (l: string[], start: string, from = 0) => { const i = l.findIndex((x, k) => k >= from && x.startsWith(start)); if (i < 0) throw new Error(start); return i; };
  const replaceAt = (l: string[], i: number, v: string) => [...l.slice(0, i), v, ...l.slice(i + 1)];
  const cases: [string, () => unknown, string][] = [
    ['end-of-file record missing', edit((l) => l.slice(0, -1)), 'IBKR.TruncatedReport'],
    ['content after the end-of-file record', edit((l) => [...l, '"x"']), 'IBKR.V2ContentAfterEnd'],
    ['a blank line after the end-of-file record', edit((l) => [...l, '', '']), 'IBKR.V2ContentAfterEnd'],
    ['a malformed end-of-file record', edit((l) => replaceAt(l, l.length - 1, '"EOF","1"')), 'IBKR.V2UnexpectedLine'],
    ['an EOS count higher than the rows', edit((l) => replaceAt(l, idx(l, '"EOS","TRNT"'), '"EOS","TRNT","3","0"')), 'IBKR.V2SectionCountMismatch'],
    ['an EOS count lower than the rows', edit((l) => replaceAt(l, idx(l, '"EOS","TRNT"'), '"EOS","TRNT","1","0"')), 'IBKR.V2SectionCountMismatch'],
    ['an EOS count that is not a number', edit((l) => replaceAt(l, idx(l, '"EOS","TRNT"'), '"EOS","TRNT","two","0"')), 'IBKR.V2SectionCountMismatch'],
    ['an EOS code that does not match its section', edit((l) => replaceAt(l, idx(l, '"EOS","TRNT"'), '"EOS","FXTR","2","0"')), 'IBKR.V2SectionNotClosed'],
    ['a section without its EOS record', edit((l) => { const i = idx(l, '"EOS","TRNT"'); return [...l.slice(0, i), ...l.slice(i + 1)]; }), 'IBKR.V2SectionNotClosed'],
    ['a row of another account inside an account', edit((l) => { const i = idx(l, '"U1000001","ACME"'); return replaceAt(l, i, l[i].replace('"U1000001"', '"U1000002"')); }), 'IBKR.V2RowAccountMismatch'],
    ['BOA and EOA name different accounts', edit((l) => replaceAt(l, idx(l, '"EOA","U1000001"'), '"EOA","U1000002"')), 'IBKR.V2AccountNotClosed'],
    ['an account without its EOA record', edit((l) => { const i = idx(l, '"EOA","U1000001"'); return [...l.slice(0, i), ...l.slice(i + 1)]; }), 'IBKR.V2AccountNotClosed'],
    ['the same account twice', edit((l) => replaceAt(replaceAt(l, idx(l, '"BOA","U1000002"'), '"BOA","U1000001"'), idx(l, '"EOA","U1000002"'), '"EOA","U1000001"')), 'IBKR.DuplicateAccountSectionSet'],
    ['a missing section', edit((l) => { const a = idx(l, '"BOS","CORP"'); const b = idx(l, '"EOS","CORP"'); return [...l.slice(0, a), ...l.slice(b + 1)]; }), 'IBKR.V2SectionOrder'],
    ['an extra section', edit((l) => { const a = idx(l, '"BOS","TRFR"'); const b = idx(l, '"EOS","TRFR"'); return [...l.slice(0, b + 1), ...l.slice(a, b + 1), ...l.slice(b + 1)]; }), 'IBKR.V2AccountNotClosed'],
    ['sections in the wrong order', edit((l) => {
      const a = idx(l, '"BOS","CORP"'); const b = idx(l, '"EOS","CORP"'); const c = idx(l, '"BOS","CTRN"'); const d = idx(l, '"EOS","CTRN"');
      return [...l.slice(0, a), ...l.slice(c, d + 1), ...l.slice(a, b + 1), ...l.slice(d + 1)];
    }), 'IBKR.V2SectionOrder'],
    ['a section with another name (e.g. settlement date basis)', edit((l) => replaceAt(l, idx(l, '"BOS","TRNT"'), '"BOS","TRNT","Trades; settlement date basis"')), 'IBKR.V2SectionOrder'],
    ['an unknown section code', edit((l) => replaceAt(l, idx(l, '"BOS","CORP"'), '"BOS","OPTN","Corporate Actions"')), 'IBKR.V2SectionOrder'],
    ['the original column name in a v2 section', edit((l) => replaceAt(l, idx(l, '"ClientAccountID"'), [`"AccountAlias"`, ...TRADES_FIELDS.slice(1).map((f) => `"${f}"`)].join(','))), 'IBKR.V2UnexpectedHeader'],
    ['a changed column header', edit((l) => { const i = idx(l, '"ClientAccountID"'); return replaceAt(l, i, l[i].replace('"NetCash"', '"Proceeds"')); }), 'IBKR.V2UnexpectedHeader'],
    ['an unknown record between accounts', edit((l) => { const i = idx(l, '"BOA","U1000002"'); return [...l.slice(0, i), '"MSG","x"', ...l.slice(i)]; }), 'IBKR.V2UnexpectedLine'],
    ['a second BOF record', edit((l) => [l[0], l[0], ...l.slice(1)]), 'IBKR.V2UnexpectedLine'],
    ['an empty line inside a section', edit((l) => { const i = idx(l, '"EOS","TRNT"'); return [...l.slice(0, i), '', ...l.slice(i)]; }), 'IBKR.V2UnexpectedLine'],
    ['a row of the wrong width', edit((l) => { const i = idx(l, '"EOS","TRNT"'); return [...l.slice(0, i), '"U1000001","x"', ...l.slice(i)]; }), 'IBKR.MalformedSection'],
    ['no account at all', edit((l) => [l[0], l[l.length - 1]]), 'IBKR.NoSectionsFound'],
    ['a header (BOF) with fewer fields', edit((l) => replaceAt(l, 0, '"BOF","U1000002","HoldingsHub Export v2","5","2026-03-01","2026-03-31","2026-04-01;09:00:00"')), 'IBKR.V2InvalidHeader'],
    ['a header without query name', edit((l) => replaceAt(l, 0, '"BOF","U1000002","","5","2026-03-01","2026-03-31","2026-04-01;09:00:00","100","100"')), 'IBKR.V2InvalidHeader'],
    ['a reversed period', edit((l) => replaceAt(l, 0, '"BOF","U1000002","HoldingsHub Export v2","5","2026-03-31","2026-03-01","2026-04-01;09:00:00","100","100"')), 'IBKR.V2InvalidPeriod'],
    ['an impossible period date', edit((l) => replaceAt(l, 0, '"BOF","U1000002","HoldingsHub Export v2","5","2026-02-30","2026-03-31","2026-04-01;09:00:00","100","100"')), 'IBKR.V2InvalidPeriod'],
    ['a period in another date format', edit((l) => replaceAt(l, 0, '"BOF","U1000002","HoldingsHub Export v2","5","20260301","20260331","2026-04-01;09:00:00","100","100"')), 'IBKR.V2InvalidPeriod'],
    ['a missing generation time', edit((l) => replaceAt(l, 0, '"BOF","U1000002","HoldingsHub Export v2","5","2026-03-01","2026-03-31","","100","100"')), 'IBKR.V2InvalidHeader'],
    ['an unparseable generation time', edit((l) => replaceAt(l, 0, '"BOF","U1000002","HoldingsHub Export v2","5","2026-03-01","2026-03-31","2026-04-01;25:00:00","100","100"')), 'IBKR.V2InvalidHeader'],
  ];
  for (const [name, make, code] of cases) {
    it(name, () => expect(refusal(make).code).toBe(code));
  }
});
