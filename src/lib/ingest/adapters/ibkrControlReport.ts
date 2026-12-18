// IBKR "HoldingsHub Control" Flex report: strict parser (broker ingestion
// step 4, Step 2; docs/BROKER-INGESTION-DESIGN.md §17).
//
// IBKR-specific only. The control query (created in Step 0) gives, for one
// day D (IBKR's "Last Business Day"), per account: the Cash Report (CRTT,
// trade date basis: the base-currency summary and one row per currency), Open
// Positions (POST, summary) and FX Balances (FXPO, summary). These are the
// broker's own reconciliation figures. They are never imported.
//
// Pure: no database, network, filesystem or clock. Every amount is kept as
// IBKR's text, so the reconciliation can use it as an exact decimal.
//
// Strict: the report is accepted only in the exact layout observed in Step 0
// (header and trailer records, three sections per account in IBKR's order,
// exact column headers, every section count checked, account numbers on
// every row). Anything else stops the reconciliation (IbkrReportError,
// code 'IBKR.Control…'); nothing is guessed. The meaning of BOF fields 4, 8
// and 9 and of the EOS second figure is undocumented: recorded, never relied
// on.

import { parseLine, IbkrReportError } from './ibkr';

export const CONTROL_QUERY_NAME = 'HoldingsHub Control';

export const CONTROL_SECTIONS = [
  { code: 'CRTT', name: 'Cash Report; trade date basis' },
  { code: 'POST', name: 'Position; trade date basis' },
  { code: 'FXPO', name: 'FX Balances' },
] as const;

export const CRTT_FIELDS = ['ClientAccountID', 'CurrencyPrimary', 'LevelOfDetail', 'FromDate', 'ToDate', 'StartingCash',
  'FXTranslationGain/Loss', 'EndingCash', 'EndingSettledCash'];
export const POST_FIELDS = ['ClientAccountID', 'CurrencyPrimary', 'FXRateToBase', 'AssetClass', 'Symbol', 'Description',
  'Conid', 'ISIN', 'ListingExchange', 'Multiplier', 'ReportDate', 'Quantity', 'MarkPrice', 'PositionValue',
  'CostBasisPrice', 'CostBasisMoney', 'FifoPnlUnrealized', 'Side', 'LevelOfDetail'];
export const FXPO_FIELDS = ['ClientAccountID', 'AssetClass', 'ReportDate', 'FunctionalCurrency', 'FXCurrency', 'Quantity',
  'CostPrice', 'CostBasis', 'ClosePrice', 'Value', 'UnrealizedP/L', 'LevelOfDetail'];
const FIELDS: Record<string, string[]> = { CRTT: CRTT_FIELDS, POST: POST_FIELDS, FXPO: FXPO_FIELDS };

/** Cash Report figures for one currency (or the base-currency summary), as IBKR wrote them. */
export type ControlCash = { starting: string; fxTranslation: string; ending: string; endingSettled: string; line: number };

export type ControlPosition = {
  symbol: string; currency: string; assetClass: string; description: string; conid: string; isin: string;
  multiplier: string; quantity: string; side: string; line: number;
};

/** One FX Balances row: a currency held, its quantity, GBP cost basis (IBKR writes it negative), close rate, value and unrealised P/L. */
export type ControlFxBalance = {
  currency: string; quantity: string; costPrice: string; costBasis: string; close: string; value: string; unrealized: string; line: number;
};

export type ControlAccount = {
  account: string;
  /** 1-based line of the BOA record. */
  line: number;
  cash: { base: ControlCash; currencies: Record<string, ControlCash> };
  positions: ControlPosition[];
  /** FX Balances. `functional` is the functional (base) currency the rows state, or null when the section is empty. */
  fxBalances: { functional: string | null; rows: ControlFxBalance[] };
  /** Per section: the EOS row count (checked) and EOS total (recorded only). */
  sections: Record<'CRTT' | 'POST' | 'FXPO', { rows: number; eosTotal: string }>;
};

export type IbkrControlReport = {
  header: {
    /** BOF account: recorded only. */
    account: string;
    queryName: string;
    /** The single day the report is for (IBKR's last business day): the reconciliation date D. */
    date: string;
    /** As written by IBKR, "YYYY-MM-DD;HH:MM:SS", in IBKR's time zone (ibkrTime.ts). */
    generated: string;
    /** BOF fields 4, 8 and 9 as written; meaning undocumented, never relied on. */
    unexplained: string[];
  };
  accounts: ControlAccount[];
};

function fail(code: string, message: string, line: number | null = null): never {
  throw new IbkrReportError(`IBKR.Control${code}`, `Control report: ${message}${line ? ` (line ${line})` : ''}`, line);
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const NUMBER = /^-?(\d+(\.\d*)?|\.\d+)$/;
const CCY = /^[A-Z]{3}$/;

function isRealDate(iso: string): boolean {
  if (!ISO_DATE.test(iso)) return false;
  const d = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso;
}

function num(v: string, what: string, line: number): string {
  if (!NUMBER.test(v)) fail('InvalidNumber', `${what} is not a plain number: "${v}"`, line);
  return v;
}

/**
 * Parses and validates a HoldingsHub Control report. Throws IbkrReportError
 * (code 'IBKR.Control…') on anything outside the expected layout.
 */
export function parseIbkrControlReport(bytes: Uint8Array): IbkrControlReport {
  if (bytes.length === 0) fail('Empty', 'the report is empty');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    fail('InvalidEncoding', 'the report is not valid UTF-8 text');
  }
  const lines = text.split(/\r\n|\r|\n/);
  // IBKR writes no final line break; one is tolerated. Anything after EOF is refused.
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  const at = (i: number): string[] => {
    if (i >= lines.length) fail('Truncated', 'the report ends before its end-of-file record, so it is incomplete');
    return parseLine(lines[i], i + 1);
  };

  const bof = at(0);
  if (bof[0] !== 'BOF') fail('NotControlReport', 'the report does not start with IBKR\'s header record (BOF)', 1);
  if (bof.length !== 9) fail('InvalidHeader', `the header (BOF) has ${bof.length} fields; 9 are expected`, 1);
  const [, bofAccount, queryName, u4, from, to, generated, u8, u9] = bof;
  if (queryName !== CONTROL_QUERY_NAME) {
    fail('WrongQuery', `the report is from the query "${queryName}", not "${CONTROL_QUERY_NAME}"`, 1);
  }
  if (!isRealDate(from) || !isRealDate(to)) fail('InvalidPeriod', `the period "${from}" to "${to}" is not valid`, 1);
  if (from !== to) fail('NotSingleDay', `the period ${from} to ${to} is not a single day`, 1);
  const g = /^(\d{4}-\d{2}-\d{2});(\d{2}):(\d{2}):(\d{2})$/.exec(generated);
  if (!g || !isRealDate(g[1]) || Number(g[2]) > 23 || Number(g[3]) > 59 || Number(g[4]) > 59) {
    fail('InvalidHeader', `the generation time "${generated}" is not valid`, 1);
  }
  const D = from;

  const accounts: ControlAccount[] = [];
  const seen = new Set<string>();
  let i = 1;
  for (;;) {
    const f = at(i);
    if (f[0] === 'EOF') {
      if (f.length !== 1) fail('UnexpectedLine', 'the end-of-file record (EOF) is malformed', i + 1);
      if (i !== lines.length - 1) fail('ContentAfterEnd', 'there is content after the end-of-file record (EOF)', i + 2);
      break;
    }
    if (f[0] !== 'BOA' || f.length !== 2 || !f[1]) fail('UnexpectedLine', 'expected the start of an account (BOA) or the end of the file (EOF)', i + 1);
    const account = f[1];
    if (seen.has(account)) fail('DuplicateAccount', 'one account appears more than once', i + 1);
    seen.add(account);
    const entry: ControlAccount = {
      account, line: i + 1,
      cash: { base: null as unknown as ControlCash, currencies: {} },
      positions: [], fxBalances: { functional: null, rows: [] },
      sections: {} as ControlAccount['sections'],
    };
    i++;
    for (const s of CONTROL_SECTIONS) {
      const bos = at(i);
      if (bos[0] !== 'BOS' || bos.length !== 3 || bos[1] !== s.code || bos[2] !== s.name) {
        fail('SectionOrder', `expected the ${s.name} section (BOS ${s.code}); every account must have the three sections in IBKR's order`, i + 1);
      }
      i++;
      const head = at(i);
      const fields = FIELDS[s.code];
      if (head.length !== fields.length || head.some((h, k) => h !== fields[k])) {
        fail('UnexpectedHeader', `the ${s.name} section's column header is not the expected one`, i + 1);
      }
      i++;
      const rows: { line: number; r: Record<string, string> }[] = [];
      for (;;) {
        const r = at(i);
        if (r[0] === 'EOS') break;
        if (['BOF', 'EOF', 'BOA', 'EOA', 'BOS'].includes(r[0])) fail('SectionNotClosed', `the ${s.name} section has no end record (EOS)`, i + 1);
        if (r.length !== fields.length) fail('MalformedSection', `a ${s.name} row has ${r.length} fields; ${fields.length} are expected`, i + 1);
        if (r[0] !== account) fail('RowAccountMismatch', `a ${s.name} row belongs to a different account than its section`, i + 1);
        rows.push({ line: i + 1, r: Object.fromEntries(fields.map((h, k) => [h, r[k]])) });
        i++;
      }
      const eos = at(i);
      if (eos.length !== 4 || eos[1] !== s.code) fail('SectionNotClosed', `the ${s.name} section's end record (EOS) does not match it`, i + 1);
      if (!/^\d+$/.test(eos[2]) || Number(eos[2]) !== rows.length) {
        fail('SectionCountMismatch', `the ${s.name} section has ${rows.length} rows, but its end record says ${eos[2]}: the report is incomplete or altered`, i + 1);
      }
      entry.sections[s.code] = { rows: rows.length, eosTotal: eos[3] };
      i++;

      if (s.code === 'CRTT') {
        for (const { line, r } of rows) {
          if (r.FromDate !== D || r.ToDate !== D) fail('DateMismatch', `a Cash Report row is for ${r.FromDate} to ${r.ToDate}, not ${D}`, line);
          const c: ControlCash = {
            starting: num(r.StartingCash, 'StartingCash', line), fxTranslation: num(r['FXTranslationGain/Loss'], 'FXTranslationGain/Loss', line),
            ending: num(r.EndingCash, 'EndingCash', line), endingSettled: num(r.EndingSettledCash, 'EndingSettledCash', line), line,
          };
          if (r.CurrencyPrimary === 'BASE_SUMMARY') {
            if (r.LevelOfDetail !== 'BaseCurrency') fail('UnexpectedValue', `the base-currency summary has level of detail "${r.LevelOfDetail}"`, line);
            if (entry.cash.base) fail('DuplicateRow', 'two base-currency summary rows', line);
            entry.cash.base = c;
          } else {
            if (!CCY.test(r.CurrencyPrimary) || r.LevelOfDetail !== 'Currency') {
              fail('UnexpectedValue', `unexpected Cash Report row "${r.CurrencyPrimary}" / "${r.LevelOfDetail}"`, line);
            }
            if (entry.cash.currencies[r.CurrencyPrimary]) fail('DuplicateRow', `two Cash Report rows for ${r.CurrencyPrimary}`, line);
            if (c.fxTranslation !== '0') fail('UnexpectedValue', `the ${r.CurrencyPrimary} Cash Report row has an FX translation amount`, line);
            entry.cash.currencies[r.CurrencyPrimary] = c;
          }
        }
        if (!entry.cash.base) fail('MissingRow', 'the Cash Report has no base-currency summary row', entry.line);
      } else if (s.code === 'POST') {
        const symbols = new Set<string>();
        for (const { line, r } of rows) {
          if (r.LevelOfDetail !== 'SUMMARY') fail('UnexpectedValue', `an Open Positions row has level of detail "${r.LevelOfDetail}"`, line);
          if (r.ReportDate !== D) fail('DateMismatch', `an Open Positions row is for ${r.ReportDate}, not ${D}`, line);
          if (!r.Symbol) fail('UnexpectedValue', 'an Open Positions row has no symbol', line);
          if (symbols.has(r.Symbol)) fail('DuplicateRow', `two Open Positions rows for ${r.Symbol}`, line);
          symbols.add(r.Symbol);
          if (!CCY.test(r.CurrencyPrimary)) fail('UnexpectedValue', `an Open Positions row has currency "${r.CurrencyPrimary}"`, line);
          const quantity = num(r.Quantity, 'Quantity', line);
          const side = r.Side;
          if (!((side === 'Long' && !quantity.startsWith('-')) || (side === 'Short' && quantity.startsWith('-')))) {
            fail('UnexpectedValue', `an Open Positions row's side "${side}" does not agree with its quantity`, line);
          }
          entry.positions.push({ symbol: r.Symbol, currency: r.CurrencyPrimary, assetClass: r.AssetClass, description: r.Description,
            conid: r.Conid, isin: r.ISIN, multiplier: num(r.Multiplier, 'Multiplier', line), quantity, side, line });
        }
      } else {
        const currencies = new Set<string>();
        for (const { line, r } of rows) {
          if (r.LevelOfDetail !== 'SUMMARY' || r.AssetClass !== 'CASH') {
            fail('UnexpectedValue', `an FX Balances row is "${r.AssetClass}" / "${r.LevelOfDetail}"`, line);
          }
          if (r.ReportDate !== D) fail('DateMismatch', `an FX Balances row is for ${r.ReportDate}, not ${D}`, line);
          if (!CCY.test(r.FunctionalCurrency) || !CCY.test(r.FXCurrency)) fail('UnexpectedValue', 'an FX Balances row has an invalid currency', line);
          if (entry.fxBalances.functional !== null && entry.fxBalances.functional !== r.FunctionalCurrency) {
            fail('UnexpectedValue', 'FX Balances rows state different functional currencies', line);
          }
          entry.fxBalances.functional = r.FunctionalCurrency;
          if (currencies.has(r.FXCurrency)) fail('DuplicateRow', `two FX Balances rows for ${r.FXCurrency}`, line);
          currencies.add(r.FXCurrency);
          entry.fxBalances.rows.push({
            currency: r.FXCurrency, quantity: num(r.Quantity, 'Quantity', line), costPrice: num(r.CostPrice, 'CostPrice', line),
            costBasis: num(r.CostBasis, 'CostBasis', line), close: num(r.ClosePrice, 'ClosePrice', line), value: num(r.Value, 'Value', line),
            unrealized: num(r['UnrealizedP/L'], 'UnrealizedP/L', line), line,
          });
        }
      }
    }
    const eoa = at(i);
    if (eoa[0] !== 'EOA' || eoa.length !== 2 || eoa[1] !== account) fail('AccountNotClosed', 'an account\'s end record (EOA) is missing or names a different account', i + 1);
    accounts.push(entry);
    i++;
  }
  if (accounts.length === 0) fail('NoAccounts', 'the report contains no accounts');
  return { header: { account: bofAccount, queryName, date: D, generated, unexplained: [u4, u8, u9] }, accounts };
}
