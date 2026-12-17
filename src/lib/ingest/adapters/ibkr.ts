// IBKR Flex adapter (broker ingestion step 2, batch 2a).
//
// A faithful TypeScript port of the validated IBKR Importer v5 workbook
// (importers/powerquery/ibkr/: IBKR Source Lines, IBKR Forex PL Staging,
// IBKR FXM Daily, IBKR Combined Transactions v5c). It turns one combined
// IBKR Flex CSV report into the workbook's 10-column rows, plus a source key
// and a broker time per row, for the shared ingestion pipeline
// (docs/BROKER-INGESTION-DESIGN.md §1, §2).
//
// IBKR-specific only. NetCash, FXRateToBase, Forex P/L Details, AccountAlias
// and every rule below are IBKR Flex behaviour and must never be read across
// to another broker or into shared code.
//
// Pure: no database, network, filesystem or clock. Never changes its inputs.
//
// Where this differs from the workbook, it is only by refusing more:
//   - The workbook evaluates fields lazily, so some bad values (an unknown
//     Buy/Sell, an unparseable number) become error cells instead of stopping
//     the refresh. Here every such case stops the whole report.
//   - Additional structural checks (see validateStructure): the file must end
//     with a line break, every row's AccountAlias must be mapped, and the five
//     sections must come in complete per-account sets.
//
// Two layouts of the same five sections are read (readIbkrReport): the
// original query's plain CSV, exactly as before, and the "HoldingsHub Export
// v2" query's CSV with IBKR's header and trailer records (approved
// 2026-12-17). Both feed the same, unchanged transformation. Only the v2
// layout carries account numbers, its period and end-of-section counts; the
// import requires it (ibkrImport.ts). The original layout stays readable for
// the parity and analysis tools.
//
// For any report the workbook processes without errors, the rows are meant
// to be identical. That is verified by the parity comparison against the
// workbook's own output (tools/ibkr-parity/), not assumed.
//
// Excel's CSV number text and Text.From in SPL notes follow the rules approved
// 2026-12-16 (see EXCEL_TEXT_RULE); any number outside them stops the report.
// Daily FXM totals are plain left-to-right addition in file order, as
// List.Sum does (2026 report: all 52 days identical; edge-case run: ten
// times 0.1 stored as 0.99999999999999989).

/** The workbook's 10 output columns, in order. */
export const IBKR_OUTPUT_COLUMNS = [
  'portfolio', 'ticker', 'transaction_type', 'date_time', 'quantity',
  'price', 'fee', 'fxrate', 'cash_value', 'notes',
] as const;

// Section signatures: exact header rows, as in the workbook.
export const TRADES_FIELDS = ['AccountAlias', 'Symbol', 'Buy/Sell', 'DateTime', 'Quantity', 'TradePrice', 'FXRateToBase', 'NetCash', 'AssetClass', 'Description', 'TradeID', 'IBCommission'];
export const FOREXPL_FIELDS = ['AccountAlias', 'ReportDate', 'FunctionalCurrency', 'FXCurrency', 'ActivityDescription', 'DateTime', 'Quantity', 'Proceeds', 'Cost', 'RealizedP/L', 'Code', 'LevelOfDetail'];
export const CASHTXN_FIELDS = ['AccountAlias', 'Symbol', 'Type', 'Date/Time', 'Multiplier', 'Amount', 'FXRateToBase', 'CurrencyPrimary', 'AssetClass', 'Description', 'TradeID'];
export const TRANSFERS_FIELDS = ['AccountAlias', 'Symbol', 'Type', 'DateTime', 'Quantity', 'PositionAmount', 'FXRateToBase', 'CurrencyPrimary', 'AssetClass', 'Description', 'CashTransfer', 'Multiplier', 'PositionAmountInBase'];
export const CORPORATE_ACTIONS_FIELDS = ['AccountAlias', 'CurrencyPrimary', 'AssetClass', 'Symbol', 'Description', 'Conid', 'ISIN', 'Report Date', 'Date/Time', 'ActionDescription', 'Amount', 'Proceeds', 'Value', 'Quantity', 'CostBasis', 'FifoPnlRealized', 'Code', 'Type', 'TransactionID', 'ActionID', 'LevelOfDetail'];

export type SectionType = 'Trades' | 'ForexPL' | 'CashTxn' | 'Transfers' | 'CorporateActions';

const SECTION_SIGNATURES: Record<SectionType, string[]> = {
  Trades: TRADES_FIELDS,
  ForexPL: FOREXPL_FIELDS,
  CashTxn: CASHTXN_FIELDS,
  Transfers: TRANSFERS_FIELDS,
  CorporateActions: CORPORATE_ACTIONS_FIELDS,
};
export const SECTION_TYPES = Object.keys(SECTION_SIGNATURES) as SectionType[];

/** One mapped account: the Flex AccountAlias and the portfolio its rows go to. */
export type IbkrAccount = { alias: string; portfolio: string };

export type IbkrRow = {
  // The workbook's 10 columns, as values (numbers unformatted).
  portfolio: string;
  ticker: string;
  transaction_type: string;
  date_time: string;
  quantity: number;
  price: number;
  fee: number;
  fxrate: number | null;
  cash_value: number | null;
  notes: string;
  // Ingestion metadata (not part of the workbook output).
  accountAlias: string;
  keyKind: 'id' | 'content';
  /** Unqualified adapter key; the planner adds `id:IBKR:` / `ct:IBKR:…#n`. */
  key: string;
  /** Broker time with time of day, or null when the report gives only a date. */
  brokerTime: string | null;
  section: SectionType | 'FXM';
  /** 1-based source line (FXM: null, it aggregates several lines). */
  sourceLine: number | null;
  /** Numbers written into the notes by Text.From (SPL rows only), checked against the proven range. */
  noteNumbers?: number[];
  /**
   * The 10 columns exactly as Excel writes them in the saved CSV (numbers by
   * excelCsvNumberText). This is what the import pipeline receives, as it
   * receives the workbook's CSV today. The numeric fields above keep the
   * unrounded calculated values.
   */
  csv?: string[];
};

/** A row as returned by parseIbkrFlexReport: always with its Excel CSV text. */
export type IbkrOutputRow = IbkrRow & { csv: string[] };

export type SectionSet = {
  /** 1-based line number of each section's header in this set. */
  headerLines: Record<SectionType, number>;
  rowCounts: Record<SectionType, number>;
  /** The single AccountAlias of every row in this set, or null if the set has no rows. */
  alias: string | null;
};

export type IbkrStructure = {
  sectionSets: SectionSet[];
  /** Mapped aliases that appear on at least one row. */
  aliasesObserved: string[];
  /**
   * Mapped aliases that appear on no row. Structure alone never proves an
   * account is present: an account listed here needs attention, whether or
   * not an empty section set exists for it.
   */
  expectedAliasesNotObserved: string[];
  /** Which layout the report has. */
  format: 'original' | 'v2';
  /**
   * v2 only: the report's own header and its accounts, each listed by IBKR
   * with all five sections (including accounts without rows). Every listed
   * account is mapped (checked like every row's account).
   */
  v2?: { header: IbkrV2Header; accounts: IbkrV2Account[] };
};

export type IbkrControls = {
  /** Output rows per portfolio and transaction type. */
  rowCounts: Record<string, Record<string, number>>;
  /** Trades rows excluded by the workbook rule (AssetClass CASH, Symbol GBP.USD). */
  excludedGbpUsdTrades: number;
  /** Forex P/L rows at TRANSACTION level (the only ones summed). */
  forexPlTransactionRows: number;
  /** Sum of every TRANSACTION-level RealizedP/L, per portfolio, file order. */
  forexPlTotal: Record<string, number>;
  /** Sum of the FXM rows' cash_value, per portfolio, output order. */
  fxmTotal: Record<string, number>;
};

export type IbkrParseResult = {
  rows: IbkrOutputRow[];
  structure: IbkrStructure;
  controls: IbkrControls;
};

/** A report the adapter refuses. Nothing from it may be imported. */
export class IbkrReportError extends Error {
  constructor(public code: string, message: string, public line: number | null = null) {
    super(message);
    this.name = 'IbkrReportError';
  }
}

function fail(code: string, message: string, line: number | null = null): never {
  throw new IbkrReportError(code, line ? `${message} (line ${line})` : message, line);
}

// ---------------------------------------------------------------- reading

/**
 * Lines.FromBinary(…, 65001): UTF-8 text split at CR, LF or CRLF. A leading
 * byte-order mark is removed. Invalid UTF-8 is refused. The file must end
 * with a line break (a report cut off mid-line is refused); no other blank
 * line is allowed, which the section width check enforces as in the workbook.
 */
export function splitLines(bytes: Uint8Array): string[] {
  const text = decodeReportText(bytes);
  if (!/[\r\n]$/.test(text)) {
    fail('IBKR.TruncatedReport', 'The report does not end with a line break, so it may be cut off');
  }
  const lines = text.split(/\r\n|\r|\n/);
  lines.pop(); // the empty remainder after the final line break
  return lines;
}

/** UTF-8 text of a report (a leading byte-order mark removed); empty or invalid UTF-8 is refused. */
function decodeReportText(bytes: Uint8Array): string {
  if (bytes.length === 0) fail('IBKR.EmptyReport', 'The report is empty');
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    fail('IBKR.InvalidEncoding', 'The report is not valid UTF-8 text');
  }
}

/**
 * One line, parsed as Csv.Document(line, [Delimiter=",", QuoteStyle=QuoteStyle.Csv])
 * first row: comma-separated, a field may be enclosed in double quotes with
 * "" for a literal quote. An empty line gives no fields. Anything not well
 * formed (a stray quote, text after a closing quote, an unclosed quote) is
 * refused rather than interpreted.
 */
export function parseLine(line: string, lineNo: number): string[] {
  if (line === '') return [];
  const out: string[] = [];
  let i = 0;
  for (;;) {
    let field = '';
    if (line[i] === '"') {
      i++;
      for (;;) {
        if (i >= line.length) fail('IBKR.MalformedLine', 'A quoted field is not closed', lineNo);
        if (line[i] === '"') {
          if (line[i + 1] === '"') { field += '"'; i += 2; continue; }
          i++;
          break;
        }
        field += line[i++];
      }
      if (i < line.length && line[i] !== ',') fail('IBKR.MalformedLine', 'Unexpected text after a quoted field', lineNo);
    } else {
      while (i < line.length && line[i] !== ',') {
        if (line[i] === '"') fail('IBKR.MalformedLine', 'Unexpected quote inside an unquoted field', lineNo);
        field += line[i++];
      }
    }
    out.push(field);
    if (i >= line.length) return out;
    i++; // the comma
    if (i === line.length) { out.push(''); return out; }
  }
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function matchSectionType(fields: string[]): SectionType | null {
  const m = SECTION_TYPES.filter((t) => sameList(SECTION_SIGNATURES[t], fields));
  return m.length === 1 ? m[0] : null;
}

/**
 * True when one line is a recognised IBKR Flex section header (the adapter's
 * own signatures). Used by the import page to recognise an original report
 * from its first line; the adapter itself still decides on the whole file.
 */
export function isIbkrSectionHeaderLine(line: string): boolean {
  return matchSectionType(parseLine(line.replace(/^\uFEFF/, ''), 1)) !== null;
}

export type Block = { type: SectionType; headerLine: number; rows: { line: number; fields: string[] }[] };

/** DetectBlocks, as in the workbook. */
export function detectBlocks(lines: string[]): Block[] {
  const parsed = lines.map((l, i) => parseLine(l, i + 1));
  const headers: { pos: number; type: SectionType }[] = [];
  parsed.forEach((f, pos) => {
    const t = matchSectionType(f);
    if (t) headers.push({ pos, type: t });
  });
  if (headers.length === 0) fail('IBKR.NoSectionsFound', 'No recognised IBKR Flex section headers were found');
  if (headers[0].pos !== 0) {
    fail('IBKR.UnrecognisedLeadingContent',
      `${headers[0].pos} line(s) of unrecognised content come before the first recognised section header`, headers[0].pos + 1);
  }
  return headers.map((h, k) => {
    const next = k + 1 < headers.length ? headers[k + 1].pos : parsed.length;
    const width = SECTION_SIGNATURES[h.type].length;
    const rows: Block['rows'] = [];
    for (let p = h.pos + 1; p < next; p++) {
      if (parsed[p].length !== width) {
        fail('IBKR.MalformedSection',
          `Malformed ${h.type} section (header at line ${h.pos + 1}): a row has a different field count than its header. ` +
          'This usually means an unrecognised section landed inside a known one', p + 1);
      }
      rows.push({ line: p + 1, fields: parsed[p] });
    }
    return { type: h.type, headerLine: h.pos + 1, rows };
  });
}

// ---------------------------------------------------------------- "HoldingsHub Export v2" (header and trailer records)

/**
 * The v2 report: the same five sections, fields and order as the original
 * query, with IBKR's header and trailer records (verified 2026-12-17 on
 * samples S1, S2 and S3):
 *
 *   BOF, account, query name, ?, from date, to date, generated "YYYY-MM-DD;HH:MM:SS", ?, ?
 *   per account:  BOA, account
 *                 per section:  BOS, code, name / column header / rows / EOS, code, row count, total
 *                 EOA, account
 *   EOF
 *
 * The section's first column is called ClientAccountID instead of
 * AccountAlias; with "Display Account Alias in Place of Account ID" = No it
 * holds the account number. The file ends with "EOF" without a final line
 * break. Recognising the format establishes structure, completeness and the
 * report's own period only: which values are accepted as account identity is
 * decided by the caller (the import requires account numbers).
 *
 * Not relied on (recorded only): the BOF fields "?" and the EOS total, whose
 * meaning is not documented.
 */
export const V2_SECTIONS: readonly { code: string; name: string; type: SectionType }[] = [
  { code: 'TRNT', name: 'Trades; trade date basis', type: 'Trades' },
  { code: 'FXTR', name: 'Forex P/L Details', type: 'ForexPL' },
  { code: 'CORP', name: 'Corporate Actions', type: 'CorporateActions' },
  { code: 'CTRN', name: 'Cash Transactions', type: 'CashTxn' },
  { code: 'TRFR', name: 'Transfers', type: 'Transfers' },
];
const V2_ACCOUNT_COLUMN = 'ClientAccountID';
const V2_RECORD_TYPES = new Set(['BOF', 'EOF', 'BOA', 'EOA', 'BOS', 'EOS']);

export type IbkrV2Header = {
  /** BOF account: recorded only (the samples show the login account). */
  account: string;
  queryName: string;
  from: string;
  to: string;
  /** As written by IBKR, "YYYY-MM-DD;HH:MM:SS", in IBKR's time zone (see ibkrTime.ts). */
  generated: string;
  /** BOF fields 4, 8 and 9 as written; meaning undocumented, never relied on. */
  unexplained: string[];
};

export type IbkrV2Account = {
  account: string;
  /** 1-based line of the BOA record. */
  line: number;
  /** Per section: the EOS row count (checked) and EOS total (recorded only). */
  sections: Record<SectionType, { rows: number; eosTotal: string }>;
};

export type IbkrReportRead =
  | { format: 'original'; blocks: Block[] }
  | { format: 'v2'; blocks: Block[]; header: IbkrV2Header; accounts: IbkrV2Account[] };

/** True when a line is a v2 report's BOF record. Used by the import page to recognise the format from the first line. */
export function isIbkrV2HeaderLine(line: string): boolean {
  try {
    const f = parseLine(line.replace(/^\uFEFF/, ''), 1);
    return f.length > 0 && f[0] === 'BOF';
  } catch {
    return false;
  }
}

/** The report's format from its first line only: 'v2' (BOF record), 'original' (an original section header) or null. */
export function ibkrReportFormatOf(bytes: Uint8Array): 'v2' | 'original' | null {
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes); } catch { return null; }
  const i = text.search(/\r|\n/);
  const first = i === -1 ? text : text.slice(0, i);
  if (isIbkrV2HeaderLine(first)) return 'v2';
  if (isIbkrSectionHeaderLine(first)) return 'original';
  return null;
}

/**
 * Reads either format into the same section blocks, with each data row's real
 * line number. The original format is read exactly as before (detectBlocks).
 * A v2 report is accepted only in the exact layout above; any deviation stops
 * the whole report.
 */
export function readIbkrReport(bytes: Uint8Array): IbkrReportRead {
  const text = decodeReportText(bytes);
  const nl = text.search(/\r|\n/);
  const first = nl === -1 ? text : text.slice(0, nl);
  if (!isIbkrV2HeaderLine(first)) return { format: 'original', blocks: detectBlocks(splitLines(bytes)) };
  return readV2(text);
}

function readV2(text: string): Extract<IbkrReportRead, { format: 'v2' }> {
  const lines = text.split(/\r\n|\r|\n/);
  // IBKR writes no final line break; one is tolerated. Anything else after EOF is refused below.
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  const parsed: string[][] = [];
  const at = (i: number): string[] | null => {
    if (i >= lines.length) return null;
    if (parsed[i] === undefined) parsed[i] = parseLine(lines[i], i + 1);
    return parsed[i];
  };
  const ended = (where: string): never =>
    fail('IBKR.TruncatedReport', `The report ends ${where}, before its end-of-file record, so it is incomplete`);

  const bof = at(0)!;
  if (bof.length !== 9) fail('IBKR.V2InvalidHeader', `The report header (BOF) has ${bof.length} fields; 9 are expected`, 1);
  const [, account, queryName, u4, from, to, generated, u8, u9] = bof;
  if (!account || !queryName) fail('IBKR.V2InvalidHeader', 'The report header (BOF) has no account or query name', 1);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !isRealDate(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || !isRealDate(to) || from > to) {
    fail('IBKR.V2InvalidPeriod', `The report header's period "${from}" to "${to}" is not a valid period`, 1);
  }
  const g = /^(\d{4}-\d{2}-\d{2});(\d{2}):(\d{2}):(\d{2})$/.exec(generated);
  if (!g || !isRealDate(g[1]) || Number(g[2]) > 23 || Number(g[3]) > 59 || Number(g[4]) > 59) {
    fail('IBKR.V2InvalidHeader', `The report header's generation time "${generated}" is not valid`, 1);
  }
  const header: IbkrV2Header = { account, queryName, from, to, generated, unexplained: [u4, u8, u9] };

  const blocks: Block[] = [];
  const accounts: IbkrV2Account[] = [];
  const seen = new Set<string>();
  let i = 1;
  for (;;) {
    const f = at(i) ?? ended('after the last account');
    if (f[0] === 'EOF') {
      if (f.length !== 1) fail('IBKR.V2UnexpectedLine', 'The end-of-file record (EOF) is malformed', i + 1);
      if (i !== lines.length - 1) fail('IBKR.V2ContentAfterEnd', 'There is content after the end-of-file record (EOF)', i + 2);
      break;
    }
    if (f[0] !== 'BOA' || f.length !== 2 || !f[1]) {
      fail('IBKR.V2UnexpectedLine', 'Expected the start of an account (BOA) or the end of the file (EOF)', i + 1);
    }
    const acct = f[1];
    if (seen.has(acct)) fail('IBKR.DuplicateAccountSectionSet', 'One account appears more than once in the report', i + 1);
    seen.add(acct);
    const entry: IbkrV2Account = { account: acct, line: i + 1, sections: {} as IbkrV2Account['sections'] };
    i++;
    for (const s of V2_SECTIONS) {
      const bos = at(i) ?? ended(`inside an account, before its ${s.name} section`);
      if (bos[0] !== 'BOS' || bos.length !== 3 || bos[1] !== s.code || bos[2] !== s.name) {
        fail('IBKR.V2SectionOrder',
          `Expected the ${s.name} section (BOS ${s.code}) here. Every account must have the five sections in IBKR's order`, i + 1);
      }
      i++;
      const head = at(i) ?? ended(`inside the ${s.name} section`);
      const expected = [V2_ACCOUNT_COLUMN, ...SECTION_SIGNATURES[s.type].slice(1)];
      if (!sameList(head, expected)) {
        fail('IBKR.V2UnexpectedHeader', `The ${s.name} section's column header is not the expected one`, i + 1);
      }
      const headerLine = i + 1;
      i++;
      const rows: Block['rows'] = [];
      for (;;) {
        const r = at(i) ?? ended(`inside the ${s.name} section`);
        if (r[0] === 'EOS') break;
        if (r.length === 0) fail('IBKR.V2UnexpectedLine', `An empty line inside the ${s.name} section`, i + 1);
        if (V2_RECORD_TYPES.has(r[0])) {
          fail('IBKR.V2SectionNotClosed', `The ${s.name} section has no end-of-section record (EOS)`, i + 1);
        }
        if (r.length !== expected.length) {
          fail('IBKR.MalformedSection', `Malformed ${s.type} section (header at line ${headerLine}): a row has a different field count than its header`, i + 1);
        }
        if (r[0] !== acct) fail('IBKR.V2RowAccountMismatch', `A ${s.name} row belongs to a different account than its section`, i + 1);
        rows.push({ line: i + 1, fields: r });
        i++;
      }
      const eos = at(i)!;
      if (eos.length !== 4 || eos[1] !== s.code) fail('IBKR.V2SectionNotClosed', `The ${s.name} section's end record (EOS) does not match it`, i + 1);
      if (!/^\d+$/.test(eos[2]) || Number(eos[2]) !== rows.length) {
        fail('IBKR.V2SectionCountMismatch',
          `The ${s.name} section has ${rows.length} rows, but its end record says ${eos[2]}: the report is incomplete or altered`, i + 1);
      }
      entry.sections[s.type] = { rows: rows.length, eosTotal: eos[3] };
      blocks.push({ type: s.type, headerLine, rows });
      i++;
    }
    const eoa = at(i) ?? ended('inside an account, before its end record (EOA)');
    if (eoa[0] !== 'EOA' || eoa.length !== 2 || eoa[1] !== acct) {
      fail('IBKR.V2AccountNotClosed', 'An account\'s end record (EOA) is missing or names a different account', i + 1);
    }
    accounts.push(entry);
    i++;
  }
  if (accounts.length === 0) fail('IBKR.NoSectionsFound', 'The report contains no accounts');
  return { format: 'v2', blocks, header, accounts };
}

// ---------------------------------------------------------------- values

const NUMBER_RE = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

/**
 * Number.FromText for the plain decimal text IBKR writes. Anything else
 * (blank, thousands separators, words) is refused: the workbook would turn it
 * into an error, never into a number.
 */
export function numberFromText(raw: string, what: string, line: number): number {
  const t = raw.trim();
  if (!NUMBER_RE.test(t)) fail('IBKR.InvalidNumber', `${what} is not a number: "${raw}"`, line);
  const n = Number(t);
  if (!Number.isFinite(n)) fail('IBKR.InvalidNumber', `${what} is out of range: "${raw}"`, line);
  return n;
}

/** NormalizeDateTime, exactly as in the workbook, then checked for the expected shape. */
export function normalizeDateTime(raw: string, line: number): string {
  const trimmed = raw.trim();
  const withTime = trimmed.length === 10 ? `${trimmed};00:00:00` : trimmed;
  const at = withTime.indexOf(';');
  const datePart = at < 0 ? withTime : withTime.slice(0, at);
  const timePart = at < 0 ? '' : withTime.slice(at + 1);
  const out = `${datePart}T${timePart}+00:00`;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+00:00$/.test(out) || !isRealDate(datePart)) {
    fail('IBKR.InvalidDate', `Unexpected date/time "${raw}"`, line);
  }
  return out;
}

function isRealDate(iso: string): boolean {
  const d = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso;
}

/**
 * Broker time for ordering evidence: only when the report gives a time of
 * day. IBKR writes local times without an offset; like the workbook's
 * date_time, the same fixed "+00:00" is used for every row, so only the
 * order within one report is meaningful.
 */
function brokerTimeOf(raw: string): string | null {
  const t = raw.trim();
  const m = /^(\d{4}-\d{2}-\d{2});(\d{2}:\d{2}:\d{2})$/.exec(t);
  return m ? `${m[1]}T${m[2]}+00:00` : null;
}

/** CalendarDateOf (FXM Daily): the text before ";", no timezone conversion. */
function calendarDateOf(dt: string, line: number): string {
  const t = dt.trim();
  const d = t.includes(';') ? t.slice(0, t.indexOf(';')) : t;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !isRealDate(d)) fail('IBKR.InvalidDate', `Unexpected Forex P/L date/time "${dt}"`, line);
  return d;
}

/**
 * Text.From(number) as used in the SPL notes, for the proven range only
 * (checked again by excelCsvFields, which stops the report otherwise): the
 * plain shortest decimal text. Edge-case run 2026-12-16: integers, -7.5, 2.25
 * and 1234567.891 matched; -0.000012345 was written "-1.2345E-05".
 */
function textFromNumber(n: number): string {
  return String(n);
}

/** Key part: stable, unambiguous text for one field. */
function kp(v: string): string {
  return encodeURIComponent(v);
}

/** Canonical text of a parsed number, so "1.50" and "1.5" give the same key. */
function kn(n: number): string {
  return kp(String(n));
}

// ---------------------------------------------------------------- transforms

function asRecords(block: Block): (Record<string, string> & { _line: number })[] {
  const names = SECTION_SIGNATURES[block.type];
  return block.rows.map((r) => {
    const rec: Record<string, string> & { _line: number } = { _line: r.line } as never;
    names.forEach((n, i) => { rec[n] = r.fields[i]; });
    return rec;
  });
}

type Ctx = { portfolioOf: (alias: string, line: number) => string };

function transformTrades(block: Block, ctx: Ctx, excluded: { n: number }): IbkrRow[] {
  const out: IbkrRow[] = [];
  for (const r of asRecords(block)) {
    const line = r._line;
    if (r.AssetClass === 'CASH' && r.Symbol === 'GBP.USD') { excluded.n++; continue; }
    const buySell = r['Buy/Sell'];
    if (buySell !== 'BUY' && buySell !== 'SELL') {
      fail('IBKR.UnknownTradeType', `Unrecognised Trades Buy/Sell value "${buySell}" for TradeID ${r.TradeID}`, line);
    }
    if (r.TradeID.trim() === '') fail('IBKR.MissingTradeID', 'A Trades row has no TradeID, so it cannot be recognised later', line);
    const fxrate = numberFromText(r.FXRateToBase, 'FXRateToBase', line);
    const netCash = numberFromText(r.NetCash, 'NetCash', line);
    out.push({
      portfolio: ctx.portfolioOf(r.AccountAlias, line),
      ticker: r.Symbol,
      transaction_type: buySell,
      date_time: normalizeDateTime(r.DateTime, line),
      quantity: Math.abs(numberFromText(r.Quantity, 'Quantity', line)),
      price: Math.abs(numberFromText(r.TradePrice, 'TradePrice', line)),
      fee: Math.abs(numberFromText(r.IBCommission, 'IBCommission', line)),
      fxrate,
      cash_value: Math.abs(netCash * fxrate),
      notes: `${r.Symbol} | ${r.Description} : TID-${r.TradeID}`,
      accountAlias: r.AccountAlias,
      keyKind: 'id',
      key: `trade:${kp(r.TradeID.trim())}`,
      brokerTime: brokerTimeOf(r.DateTime),
      section: 'Trades',
      sourceLine: line,
    });
  }
  return out;
}

function transformCashTxn(block: Block, ctx: Ctx): IbkrRow[] {
  const out: IbkrRow[] = [];
  for (const r of asRecords(block)) {
    const line = r._line;
    const type = r.Type;
    const symbol = r.Symbol.trim();
    const ticker = symbol === '' || symbol === '--' ? 'CASH.GBP' : symbol;
    const amount = numberFromText(r.Amount, 'Amount', line);
    const fxrate = numberFromText(r.FXRateToBase, 'FXRateToBase', line);
    let t: string; let p: number; let cv: number;
    if (type === 'Broker Interest Received') { t = 'INT'; p = amount; cv = amount * fxrate; }
    else if (type === 'Dividends') { t = 'DIV'; p = amount; cv = amount * fxrate; }
    else if (type === 'Withholding Tax') { t = 'OTR'; p = amount; cv = amount * fxrate; }
    else if (type === 'Other Fees') { t = 'OTR'; p = amount; cv = amount * fxrate; }
    else if (type === 'Deposits/Withdrawals') {
      t = amount > 0 ? 'DEP' : 'WIT'; p = Math.abs(amount); cv = Math.abs(amount) * fxrate;
    } else {
      fail('IBKR.UnknownCashTxnType', `Unrecognised Cash Transactions Type "${type}" (TradeID ${r.TradeID})`, line);
    }
    out.push({
      portfolio: ctx.portfolioOf(r.AccountAlias, line),
      ticker,
      transaction_type: t,
      date_time: normalizeDateTime(r['Date/Time'], line),
      quantity: 1,
      price: p,
      fee: 0,
      fxrate,
      cash_value: cv,
      notes: `${ticker} | ${r.Description} : TID-${r.TradeID}`,
      accountAlias: r.AccountAlias,
      keyKind: 'content',
      // Content key: fields that do not change between reports. Description
      // is excluded (design §2); the planner adds the occurrence number.
      key: ['cash', kp(type), kp(symbol), kp(r['Date/Time'].trim()), kn(amount), kp(r.CurrencyPrimary.trim())].join('|'),
      brokerTime: brokerTimeOf(r['Date/Time']),
      section: 'CashTxn',
      sourceLine: line,
    });
  }
  return out;
}

function transformTransfers(block: Block, ctx: Ctx): IbkrRow[] {
  const out: IbkrRow[] = [];
  for (const r of asRecords(block)) {
    const line = r._line;
    const type = r.Type;
    const portfolio = ctx.portfolioOf(r.AccountAlias, line);
    const fxrate = numberFromText(r.FXRateToBase, 'FXRateToBase', line);
    const base = {
      portfolio, fee: 0, fxrate,
      date_time: normalizeDateTime(r.DateTime, line),
      accountAlias: r.AccountAlias,
      keyKind: 'content' as const,
      brokerTime: brokerTimeOf(r.DateTime),
      section: 'Transfers' as const,
      sourceLine: line,
    };
    if (type === 'INTERCOMPANY' || type === 'ISA_UK') {
      const rawQty = numberFromText(r.Quantity, 'Quantity', line);
      const quantity = Math.abs(rawQty);
      // As in the workbook, PositionAmount is only read when the quantity is not zero.
      const price = quantity === 0 ? 0 : Math.abs(numberFromText(r.PositionAmount, 'PositionAmount', line)) / quantity;
      out.push({
        ...base,
        ticker: r.Symbol,
        transaction_type: rawQty > 0 ? 'TIN' : 'TOT',
        quantity,
        price,
        cash_value: null,
        notes: `${r.Symbol} | ${r.Description}`,
        key: ['xfer', kp(type), kp(r.Symbol.trim()), kp(r.DateTime.trim()), kn(rawQty), kp(r.CurrencyPrimary.trim())].join('|'),
      });
    } else if (type === 'INTERNAL') {
      const cashTransfer = numberFromText(r.CashTransfer, 'CashTransfer', line);
      const amount = Math.abs(cashTransfer);
      out.push({
        ...base,
        ticker: 'CASH.GBP',
        transaction_type: cashTransfer > 0 ? 'TIN' : 'TOT',
        quantity: 1,
        price: amount,
        cash_value: amount * fxrate,
        notes: `CASH.GBP | ${r.Description}`,
        key: ['xfer', kp(type), kp(r.Symbol.trim()), kp(r.DateTime.trim()), kn(cashTransfer), kp(r.CurrencyPrimary.trim())].join('|'),
      });
    } else {
      fail('IBKR.UnknownTransferType', `Unrecognised Transfers Type "${type}": not assumed inbound or outbound`, line);
    }
  }
  return out;
}

type CaResult = { spl: IbkrRow; oldTicker: string; newTicker: string };

function transformCorporateActions(block: Block, ctx: Ctx): CaResult[] {
  const recs = asRecords(block);
  const unsupported = [...new Set(recs.filter((r) => r.Type !== 'RS').map((r) => r.Type))];
  if (unsupported.length > 0) {
    fail('IBKR.UnsupportedCorporateActionType',
      `Unsupported Corporate Action Type(s): ${unsupported.join(', ')}. Only 'RS' (split) events are supported`);
  }
  // Table.Group(…, {"AccountAlias","ActionID"}): groups in order of first appearance.
  const groups = new Map<string, typeof recs>();
  for (const r of recs) {
    const g = `${r.AccountAlias}\u0000${r.ActionID}`;
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g)!.push(r);
  }
  const out: CaResult[] = [];
  for (const legs of groups.values()) {
    const { AccountAlias: alias, ActionID: actionId } = legs[0];
    const line = legs[0]._line;
    if (legs.length !== 2) {
      fail('IBKR.CorporateActionGroupShape', `Corporate Action ActionID ${actionId} has ${legs.length} leg(s), expected exactly 2`, line);
    }
    const reportDates = new Set(legs.map((l) => l['Report Date']));
    const types = new Set(legs.map((l) => l.Type));
    if (reportDates.size !== 1 || types.size !== 1) {
      fail('IBKR.CorporateActionGroupMismatch', `Corporate Action ActionID ${actionId} has inconsistent Report Date and/or Type across its legs`, line);
    }
    const qty = legs.map((l) => numberFromText(l.Quantity, 'Quantity', l._line));
    const neg = legs.filter((_, i) => qty[i] < 0);
    const pos = legs.filter((_, i) => qty[i] > 0);
    if (neg.length !== 1 || pos.length !== 1) {
      fail('IBKR.CorporateActionGroupSign', `Corporate Action ActionID ${actionId} does not have exactly one negative (old) and one positive (new) leg`, line);
    }
    const oldLeg = neg[0]; const newLeg = pos[0];
    const oldQty = qty[legs.indexOf(oldLeg)]; const newQty = qty[legs.indexOf(newLeg)];
    if (actionId.trim() === '') fail('IBKR.MissingActionID', 'A Corporate Action has no ActionID, so it cannot be recognised later', line);
    out.push({
      spl: {
        portfolio: ctx.portfolioOf(alias, line),
        ticker: newLeg.Symbol,
        transaction_type: 'SPL',
        date_time: normalizeDateTime(newLeg['Report Date'], newLeg._line),
        quantity: newQty / Math.abs(oldQty),
        price: 0,
        fee: 0,
        fxrate: null,
        cash_value: null,
        notes: `${newLeg.Symbol} | IBKR Corporate Action Split : ActionID ${actionId}, ` +
          `${oldLeg.Symbol} ${textFromNumber(oldQty)} -> ${newLeg.Symbol} ${textFromNumber(newQty)}`,
        accountAlias: alias,
        keyKind: 'id',
        key: `action:${kp(actionId.trim())}`,
        noteNumbers: [oldQty, newQty],
        brokerTime: null,
        section: 'CorporateActions',
        sourceLine: newLeg._line,
      },
      oldTicker: oldLeg.Symbol,
      newTicker: newLeg.Symbol,
    });
  }
  return out;
}

/** Forex PL Staging + FXM Daily: one FXM row per account and calendar date with a non-zero total. */
function fxmDaily(blocks: Block[], ctx: Ctx, controls: IbkrControls): IbkrRow[] {
  type G = { alias: string; date: string; sum: number; count: number; firstLine: number };
  const groups = new Map<string, G>();
  for (const block of blocks) {
    for (const r of asRecords(block)) {
      if (r.LevelOfDetail !== 'TRANSACTION') continue;
      const line = r._line;
      const portfolio = ctx.portfolioOf(r.AccountAlias, line);
      const pl = numberFromText(r['RealizedP/L'], 'RealizedP/L', line);
      controls.forexPlTransactionRows++;
      controls.forexPlTotal[portfolio] = (controls.forexPlTotal[portfolio] ?? 0) + pl;
      const date = calendarDateOf(r.DateTime, line);
      const g = `${r.AccountAlias}\u0000${date}`;
      if (!groups.has(g)) groups.set(g, { alias: r.AccountAlias, date, sum: 0, count: 0, firstLine: line });
      const e = groups.get(g)!;
      // PROVISIONAL: List.Sum as plain left-to-right addition in file order.
      e.sum += pl;
      e.count++;
    }
  }
  const rows: IbkrRow[] = [];
  for (const e of groups.values()) {
    if (e.sum === 0) continue; // omitted only when the summed total is exactly zero
    rows.push({
      portfolio: ctx.portfolioOf(e.alias, e.firstLine),
      ticker: 'CASH.GBP',
      transaction_type: 'FXM',
      date_time: `${e.date}T00:00:00+00:00`,
      quantity: 1,
      price: e.sum,
      fee: 0,
      fxrate: null,
      cash_value: e.sum,
      notes: `IBKR realised FX movement (${e.count} events)`,
      accountAlias: e.alias,
      keyKind: 'content',
      key: `fxm|${e.date}`,
      brokerTime: null,
      section: 'FXM',
      sourceLine: null,
    });
  }
  // FXM Daily's own sort (date_time, then portfolio).
  return stableSort(rows);
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Table.Sort by date_time, then portfolio, ascending. Rows that tie on both
 * keep the source report's order. Power Query's sort does not keep any fixed
 * order for ties (2026 parity: 13 of 31 tied pairs swapped, with no pattern),
 * so it is deliberately not imitated; parity accepts differences only within
 * genuine ties (approved 2026-12-16).
 */
function stableSort(rows: IbkrRow[]): IbkrRow[] {
  return rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => cmp(a.r.date_time, b.r.date_time) || cmp(a.r.portfolio, b.r.portfolio) || a.i - b.i)
    .map((x) => x.r);
}

// ---------------------------------------------------------------- structure

/**
 * Checks beyond the workbook. The five sections must come in complete sets,
 * one set per account, each section exactly once per set; all rows of a set
 * belong to one account; no account has two sets. These checks show the file
 * is well formed. They do NOT prove it is complete: that is decided from the
 * observed accounts and the stated period by the caller.
 */
function validateStructure(blocks: Block[], accounts: IbkrAccount[]): IbkrStructure {
  const sets: SectionSet[] = [];
  let cur: { headerLines: Partial<Record<SectionType, number>>; rowCounts: Partial<Record<SectionType, number>>; aliases: Set<string> } | null = null;
  const close = () => {
    if (!cur) return;
    const missing = SECTION_TYPES.filter((t) => cur!.headerLines[t] === undefined);
    if (missing.length > 0) {
      fail('IBKR.IncompleteSectionSet',
        `Section set ${sets.length + 1} is missing: ${missing.join(', ')}. Every account must have all five sections`);
    }
    if (cur.aliases.size > 1) {
      fail('IBKR.MixedAccountsInSectionSet', `Section set ${sets.length + 1} contains rows for more than one account`);
    }
    sets.push({
      headerLines: cur.headerLines as Record<SectionType, number>,
      rowCounts: cur.rowCounts as Record<SectionType, number>,
      alias: cur.aliases.size === 1 ? [...cur.aliases][0] : null,
    });
  };
  for (const b of blocks) {
    if (!cur || cur.headerLines[b.type] !== undefined) {
      close();
      cur = { headerLines: {}, rowCounts: {}, aliases: new Set() };
    }
    cur.headerLines[b.type] = b.headerLine;
    cur.rowCounts[b.type] = b.rows.length;
    for (const r of b.rows) cur.aliases.add(r.fields[0]);
  }
  close();
  const seen = sets.map((s) => s.alias).filter((a): a is string => a !== null);
  if (new Set(seen).size !== seen.length) {
    fail('IBKR.DuplicateAccountSectionSet', 'One account appears in more than one section set');
  }
  const expected = accounts.map((a) => a.alias);
  return {
    sectionSets: sets,
    aliasesObserved: expected.filter((a) => seen.includes(a)),
    expectedAliasesNotObserved: expected.filter((a) => !seen.includes(a)),
    format: 'original',
  };
}

// ---------------------------------------------------------------- entry point

/**
 * Parse one combined IBKR Flex CSV report.
 *
 * `accounts` maps each Flex AccountAlias to its portfolio. It comes from data
 * (portfolios.broker_account_ref), never from code. Any row with an alias not
 * in the map stops the whole report.
 *
 * Throws IbkrReportError for any report it refuses; returns rows only for a
 * report it accepts in full.
 */
export function parseIbkrFlexReport(bytes: Uint8Array, accounts: IbkrAccount[]): IbkrParseResult {
  const { rows, structure, controls } = computeIbkrRows(bytes, accounts);
  // Excel's text for every row; an unproven number stops the whole report.
  const withCsv = rows.map((r): IbkrOutputRow => {
    try {
      return { ...r, csv: excelCsvFields(r) };
    } catch (e) {
      if (e instanceof UnsupportedFieldValue) {
        const where = r.sourceLine ? `${r.section} row` : `${r.section} row for ${r.date_time.slice(0, 10)}`;
        fail('IBKR.UnsupportedValue',
          `${where} (${r.portfolio}, ${r.transaction_type}), ${e.message} ` +
          'The native importer cannot reproduce Excel exactly for this value, so nothing from this report was imported. ' +
          'Use the Excel workbook and HoldingsHub CSV import for this report, and keep this message so the case can be reviewed.',
          r.sourceLine);
      }
      throw e;
    }
  });
  return { rows: withCsv, structure, controls };
}

/**
 * The workbook's transformation without the CSV text step: rows with their
 * calculated (unrounded) values. Used by parseIbkrFlexReport, and on its own
 * only by the evidence tools that study Excel's number text
 * (tools/ibkr-parity/). Never feed its rows to the import pipeline.
 */
export function computeIbkrRows(bytes: Uint8Array, accounts: IbkrAccount[]): { rows: IbkrRow[]; structure: IbkrStructure; controls: IbkrControls } {
  if (accounts.length === 0) fail('IBKR.NoAccounts', 'No IBKR accounts are mapped to portfolios');
  const byAlias = new Map<string, string>();
  for (const a of accounts) {
    if (!a.alias || !a.portfolio) fail('IBKR.InvalidAccountMap', 'An account mapping has an empty alias or portfolio');
    if (byAlias.has(a.alias)) fail('IBKR.InvalidAccountMap', 'An account alias is mapped twice');
    byAlias.set(a.alias, a.portfolio);
  }
  const ctx: Ctx = {
    portfolioOf: (alias, line) => {
      const p = byAlias.get(alias);
      if (p === undefined) {
        fail('IBKR.UnknownAccount', `Unknown IBKR account "${alias}" (not linked to any portfolio). Unknown accounts are never dropped or imported`, line);
      }
      return p;
    },
  };

  const read = readIbkrReport(bytes);
  const blocks = read.blocks;
  // Every row's account must be mapped, in every section (the workbook checks
  // this lazily, only for rows it outputs).
  for (const b of blocks) for (const r of b.rows) ctx.portfolioOf(r.fields[0], r.line);
  // v2: so must every account IBKR lists, including one whose sections are all empty.
  if (read.format === 'v2') for (const a of read.accounts) ctx.portfolioOf(a.account, a.line);
  const structure = validateStructure(blocks, accounts);
  if (read.format === 'v2') {
    // One section set per listed account, in order; an empty set is that account's.
    if (structure.sectionSets.length !== read.accounts.length) {
      fail('IBKR.V2SectionOrder', 'The section sets do not correspond one-to-one to the accounts listed in the report');
    }
    structure.sectionSets.forEach((s, k) => {
      if (s.alias !== null && s.alias !== read.accounts[k].account) {
        fail('IBKR.V2RowAccountMismatch', 'A section set contains rows of a different account than its account record', read.accounts[k].line);
      }
      s.alias = read.accounts[k].account;
    });
    structure.format = 'v2';
    structure.v2 = { header: read.header, accounts: read.accounts };
  }

  const controls: IbkrControls = {
    rowCounts: {}, excludedGbpUsdTrades: 0, forexPlTransactionRows: 0, forexPlTotal: {}, fxmTotal: {},
  };

  // Corporate Actions first, so the SPL rows and the ticker map come from one validated grouping.
  const ca = blocks.filter((b) => b.type === 'CorporateActions').flatMap((b) => transformCorporateActions(b, ctx));
  const tickerMap = new Map<string, string>();
  for (const c of ca) {
    const prev = tickerMap.get(c.oldTicker);
    if (prev !== undefined && prev !== c.newTicker) {
      fail('IBKR.AmbiguousCorporateActionMapping',
        `Old ticker "${c.oldTicker}" resolves to more than one new ticker across Corporate Action events`);
    }
    tickerMap.set(c.oldTicker, c.newTicker);
  }

  const excluded = { n: 0 };
  const main: IbkrRow[] = [];
  for (const b of blocks) {
    if (b.type === 'Trades') main.push(...transformTrades(b, ctx, excluded));
    else if (b.type === 'CashTxn') main.push(...transformCashTxn(b, ctx));
    else if (b.type === 'Transfers') main.push(...transformTransfers(b, ctx));
  }
  controls.excludedGbpUsdTrades = excluded.n;
  main.push(...ca.map((c) => c.spl));
  const fxm = fxmDaily(blocks.filter((b) => b.type === 'ForexPL'), ctx, controls);

  // One table-level rename from the Corporate Action map, applied once to
  // every row (no chaining). Notes keep the raw IBKR symbol.
  const combined = [...main, ...fxm].map((r) => {
    const mapped = tickerMap.get(r.ticker);
    return mapped === undefined ? r : { ...r, ticker: mapped };
  });
  const rows = stableSort(combined);

  for (const r of rows) {
    const c = (controls.rowCounts[r.portfolio] ??= {});
    c[r.transaction_type] = (c[r.transaction_type] ?? 0) + 1;
    if (r.transaction_type === 'FXM') controls.fxmTotal[r.portfolio] = (controls.fxmTotal[r.portfolio] ?? 0) + (r.cash_value as number);
  }
  return { rows, structure, controls };
}

// ---------------------------------------------------------------- CSV text (Excel's rule)

/**
 * How Excel's "Save As CSV UTF-8" writes the workbook's numbers (General
 * format). Approved 2026-12-16 from two workbook runs: the real 2026 report
 * (workbook copy c2eae1be4cf9, CSV bb91b097b99d) and the synthetic edge-case
 * report (workbook 6750fba9af69, CSV 3180e2eda267; a narrow-column save was
 * byte-identical, so column width has no effect):
 *   1. the value is first rounded to 15 significant digits;
 *   2. it is then shortened, by rounding decimals, to at most 11 characters,
 *      not counting a minus sign; trailing zeros are not written;
 *   3. an exactly half-way value rounds up, away from zero, on the 15-digit
 *      decimal;
 *   4. ordinary notation up to 11 integer digits; Excel switches to scientific
 *      notation (6 significant digits) for 12 or more integer digits and for
 *      very small numbers.
 * The rule is applied only where those runs prove Excel's behaviour. Every
 * other number, and every number Excel would write in scientific notation,
 * stops the report: scientific text keeps only 6 significant digits, and the
 * CSV import would read it back as a different number. The calculation is
 * never changed; only the written text is produced here.
 */
export const EXCEL_TEXT_RULE = {
  maxChars: 11,
  /** Ordinary notation proven up to this many integer digits (12345678901). */
  maxIntDigits: 11,
  /** Shortening proven for 0 to 7 integer digits (1234567.891234 -> 1234567.891). */
  maxIntDigitsWhenShortened: 7,
  /** Zeros after the point before the first digit: written in full up to 6 (0.0000001). */
  maxLeadingZeros: 6,
  /** …and shortened only up to 3 (0.000123456789012 -> 0.000123457). */
  maxLeadingZerosWhenShortened: 3,
};

export type UnverifiedReason = 'not_finite' | 'scientific_large' | 'scientific_small' | 'unproven_shortening';

export class UnverifiedNumberFormat extends Error {
  constructor(public value: number, public reason: UnverifiedReason, message: string) {
    super(message);
  }
}

const REASON_TEXT: Record<UnverifiedReason, string> = {
  not_finite: 'it is not a finite number',
  scientific_large: 'it has 12 or more integer digits, which Excel writes in scientific notation with only 6 significant digits',
  scientific_small: 'it is too small for Excel to write in ordinary notation; Excel writes it in scientific notation with only 6 significant digits',
  unproven_shortening: 'Excel would shorten it in a way not yet proven against the workbook',
};

function unverified(v: number, reason: UnverifiedReason): never {
  throw new UnverifiedNumberFormat(v, reason, REASON_TEXT[reason]);
}

/** The exact decimal digits of |v| at 15 significant digits, as integer and fraction parts (no exponent). */
function decimal15(v: number): { ip: string; fp: string } {
  const [m, e] = Math.abs(v).toExponential(14).split('e');
  const exp = Number(e);
  const digits = m.replace('.', ''); // 15 digits
  let ip: string; let fp: string;
  if (exp >= 0) {
    ip = digits.slice(0, exp + 1).padEnd(exp + 1, '0');
    fp = digits.slice(exp + 1);
  } else {
    ip = '0';
    fp = '0'.repeat(-exp - 1) + digits;
  }
  return { ip, fp: fp.replace(/0+$/, '') };
}

/** Add one unit in the last place of a string of decimal digits. */
function incrementDigits(d: string): string {
  const a = d.split('');
  let i = a.length - 1;
  while (i >= 0) {
    if (a[i] === '9') { a[i] = '0'; i--; continue; }
    a[i] = String(Number(a[i]) + 1);
    return a.join('');
  }
  return '1' + a.join('');
}

/** The text Excel writes for one number cell, or '' for an empty cell. Throws UnverifiedNumberFormat outside the proven rule. */
export function excelCsvNumberText(v: number | null): string {
  if (v === null) return '';
  if (!Number.isFinite(v)) unverified(v, 'not_finite');
  if (v === 0) return '0';
  const R = EXCEL_TEXT_RULE;
  const sign = v < 0 ? '-' : '';
  const { ip, fp } = decimal15(v);
  const intDigits = ip === '0' ? 0 : ip.length;
  const leadingZeros = ip === '0' ? /^0*/.exec(fp)![0].length : 0;
  if (intDigits > R.maxIntDigits) unverified(v, 'scientific_large');
  const full = fp ? `${ip}.${fp}` : ip;
  if (full.length <= R.maxChars) {
    if (leadingZeros > R.maxLeadingZeros) unverified(v, 'scientific_small');
    return sign + full;
  }
  // Shortening needed.
  if (ip === '0' && leadingZeros >= R.maxChars - 2) unverified(v, 'scientific_small'); // nothing significant would remain
  if (intDigits > R.maxIntDigitsWhenShortened || leadingZeros > R.maxLeadingZerosWhenShortened) {
    unverified(v, 'unproven_shortening');
  }
  const decimals = R.maxChars - ip.length - 1;
  const keep = fp.slice(0, decimals);
  const rest = fp.slice(decimals);
  let digits = ip + keep;
  if (rest[0] >= '5') digits = incrementDigits(digits); // half-way and above: away from zero
  const newIp = digits.slice(0, digits.length - keep.length);
  const newFp = digits.slice(digits.length - keep.length).replace(/0+$/, '');
  return sign + (newFp ? `${newIp}.${newFp}` : newIp);
}

/**
 * Whether Text.From(n) is proven to give String(n): 0, or 0.0001 <= |n| <
 * 1e15 with at most 15 significant digits. Outside that, Power Query uses
 * scientific notation or a 15-digit form not yet proven.
 */
export function textFromIsProven(n: number): boolean {
  if (n === 0) return true;
  const a = Math.abs(n);
  if (!Number.isFinite(n) || a < 1e-4 || a >= 1e15) return false;
  const sig = String(a).replace('.', '').replace(/^0+/, '').length;
  return sig <= 15;
}

/** Refusal of one field, with the field, the value and what to do. */
export class UnsupportedFieldValue extends Error {
  constructor(public field: string, public value: number, public reason: string) {
    super(`field ${field}, value ${value}: ${reason}`);
  }
}

/** The workbook's 10 columns of one row, as Excel writes them in the saved CSV. */
export function excelCsvFields(r: IbkrRow): string[] {
  const num = (field: 'quantity' | 'price' | 'fee' | 'fxrate' | 'cash_value') => {
    try {
      return excelCsvNumberText(r[field]);
    } catch (e) {
      if (e instanceof UnverifiedNumberFormat) {
        const nearZeroFx = r.section === 'FXM' && e.reason === 'scientific_small'
          ? ' This FX day\'s rows almost cancel out: the workbook would keep a near-zero FX movement row'
          : '';
        throw new UnsupportedFieldValue(field, r[field] as number, e.message + '.' + nearZeroFx);
      }
      throw e;
    }
  };
  for (const n of r.noteNumbers ?? []) {
    if (!textFromIsProven(n)) {
      throw new UnsupportedFieldValue('notes', n, 'Power Query would write this number into the notes in a form not yet proven against the workbook.');
    }
  }
  return [
    r.portfolio, r.ticker, r.transaction_type, r.date_time,
    num('quantity'), num('price'), num('fee'), num('fxrate'), num('cash_value'), r.notes,
  ];
}
