// IBKR report controls (broker ingestion step 2, batch 2c;
// docs/BROKER-INGESTION-DESIGN.md §6, §8, §16).
//
// IBKR-specific only. Runs AFTER the accepted adapter (./ibkr.ts) and never
// changes its output: it re-reads the same report independently and proves
// that every input line is accounted for exactly once. Any failure stops the
// whole report (IbkrReportError 'IBKR.ControlFailed'); nothing is imported.
//
//   1. Line accounting. Every Trades, Cash Transactions and Transfers line
//      produced exactly one output row of its own section, account and source
//      line, or (Trades only) is a GBP.USD line the workbook excludes. Every
//      Corporate Actions line belongs to exactly one two-leg action that
//      produced exactly one SPL row. No output row is unexplained.
//   2. Forex P/L (approved 2026-12-16). Every line must be TRANSACTION level.
//      Each line is assigned to exactly one (account, calendar day). Each day
//      with a non-zero total has exactly one FXM row, for that account's
//      portfolio and that date, whose event count is the day's line count and
//      whose value is EXACTLY the workbook's file-order floating-point sum
//      (so the accepted Excel-equivalent value is checked, never changed). A
//      day without an FXM row must total exactly zero in decimal arithmetic.
//      The design's control "total of daily FXM = Forex P/L total" is then
//      evaluated in EXACT DECIMAL arithmetic on IBKR's own text values:
//      decimal addition does not depend on order, so no tolerance is needed
//      and floating-point summation order cannot cause a false failure.

import {
  readIbkrReport, numberFromText, IbkrReportError,
  TRADES_FIELDS, FOREXPL_FIELDS, CASHTXN_FIELDS, TRANSFERS_FIELDS, CORPORATE_ACTIONS_FIELDS,
  type IbkrAccount, type IbkrOutputRow, type SectionType,
} from './ibkr';

// ---------------------------------------------------------------- exact decimals

/** An exact decimal: coefficient × 10^exponent. */
export type Decimal = { c: bigint; e: number };

const B0 = BigInt(0);
const B1 = BigInt(1);
const B10 = BigInt(10);

const DECIMAL_RE = /^([+-]?)(\d+)?(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;

/** IBKR's number text as an exact decimal (no floating point). Same accepted forms as numberFromText. */
export function decimalFromText(raw: string): Decimal {
  const t = raw.trim();
  const m = DECIMAL_RE.exec(t);
  if (!m || ((m[2] ?? '') === '' && (m[3] ?? '') === '')) throw new Error(`not a number: "${raw}"`);
  const frac = m[3] ?? '';
  const c = BigInt((m[2] ?? '') + frac || '0') * (m[1] === '-' ? -B1 : B1);
  return { c, e: Number(m[4] ?? 0) - frac.length };
}

export function decimalAdd(a: Decimal, b: Decimal): Decimal {
  const e = Math.min(a.e, b.e);
  return { c: a.c * B10 ** BigInt(a.e - e) + b.c * B10 ** BigInt(b.e - e), e };
}

export function decimalIsZero(a: Decimal): boolean {
  return a.c === B0;
}

export function decimalEquals(a: Decimal, b: Decimal): boolean {
  return decimalIsZero(decimalAdd(a, { c: -b.c, e: b.e }));
}

/** Plain text, e.g. "-10.977467". */
export function decimalToString(a: Decimal): string {
  let c = a.c; let e = a.e;
  while (c !== B0 && e < 0 && c % B10 === B0) { c /= B10; e++; }
  if (c === B0) return '0';
  const neg = c < B0;
  let digits = (neg ? -c : c).toString();
  if (e >= 0) return (neg ? '-' : '') + digits + '0'.repeat(e);
  const point = digits.length + e;
  if (point <= 0) digits = '0'.repeat(1 - point) + digits;
  const at = digits.length + e;
  return (neg ? '-' : '') + digits.slice(0, at) + '.' + digits.slice(at);
}

const ZERO: Decimal = { c: B0, e: 0 };

/** The adapter's own section headers (the same lists it recognises sections by). */
const SECTION_FIELDS: Record<SectionType, string[]> = {
  Trades: TRADES_FIELDS,
  ForexPL: FOREXPL_FIELDS,
  CashTxn: CASHTXN_FIELDS,
  Transfers: TRANSFERS_FIELDS,
  CorporateActions: CORPORATE_ACTIONS_FIELDS,
};

// ---------------------------------------------------------------- types

export type IbkrAccountControl = {
  portfolio: string;
  /** Data lines per section, as read from the report. */
  lines: Record<SectionType, number>;
  trades: { rows: number; excludedGbpUsd: number };
  cashTransactions: { rows: number };
  transfers: { rows: number };
  corporateActions: { actions: number; splRows: number };
  forexPl: {
    /** TRANSACTION-level lines (every line must be one). */
    events: number;
    days: number;
    fxmRows: number;
    fxmEvents: number;
    zeroDays: number;
    zeroDayEvents: number;
    /** Exact decimal totals: all events, and the days written as FXM rows. Equal by the control. */
    exactTotal: string;
    exactFxmTotal: string;
    /** For information only: the floating-point totals, which may differ in the last digits by summation order. */
    floatForexPlTotal: number;
    floatFxmTotal: number;
  };
};

export type IbkrControls = {
  accounts: IbkrAccountControl[];
  /** Data lines in the report (all sections, all accounts). */
  dataLines: number;
  outputRows: number;
};

// ---------------------------------------------------------------- the check

function controlFail(message: string, line: number | null = null): never {
  throw new IbkrReportError('IBKR.ControlFailed',
    `Report control failed: ${message}. Nothing from this report was imported.${line ? ` (line ${line})` : ''}`, line);
}

const FXM_NOTE_RE = /^IBKR realised FX movement \((\d+) events\)$/;

/**
 * Proves that the adapter's output accounts for every line of the report
 * exactly once (see the file header). `rows` must be the parseIbkrFlexReport
 * output for the same bytes and account map. Throws IbkrReportError
 * ('IBKR.ControlFailed') on any discrepancy; returns the control figures
 * otherwise.
 */
export function checkIbkrControls(bytes: Uint8Array, accounts: IbkrAccount[], rows: IbkrOutputRow[]): IbkrControls {
  const portfolioOf = new Map(accounts.map((a) => [a.alias, a.portfolio]));
  const blocks = readIbkrReport(bytes).blocks; // either format, the same reader as the adapter

  const emptyLines = (): Record<SectionType, number> =>
    ({ Trades: 0, ForexPL: 0, CashTxn: 0, Transfers: 0, CorporateActions: 0 });
  const per = new Map<string, IbkrAccountControl>();
  const acc = (alias: string, line: number): IbkrAccountControl => {
    const portfolio = portfolioOf.get(alias);
    if (portfolio === undefined) controlFail('a line belongs to an account that is not mapped', line);
    if (!per.has(alias)) {
      per.set(alias, {
        portfolio, lines: emptyLines(),
        trades: { rows: 0, excludedGbpUsd: 0 }, cashTransactions: { rows: 0 }, transfers: { rows: 0 },
        corporateActions: { actions: 0, splRows: 0 },
        forexPl: { events: 0, days: 0, fxmRows: 0, fxmEvents: 0, zeroDays: 0, zeroDayEvents: 0,
          exactTotal: '0', exactFxmTotal: '0', floatForexPlTotal: 0, floatFxmTotal: 0 },
      });
    }
    return per.get(alias)!;
  };

  // Output rows by (section, source line); FXM rows by (account, date).
  const bySource = new Map<string, IbkrOutputRow>();
  const fxmRows = new Map<string, IbkrOutputRow>();
  const claimed = new Set<IbkrOutputRow>();
  for (const r of rows) {
    if (r.section === 'FXM') {
      const k = `${r.accountAlias}\u0000${r.date_time.slice(0, 10)}`;
      if (fxmRows.has(k)) controlFail(`two FX gain/loss rows for one account on ${r.date_time.slice(0, 10)}`);
      fxmRows.set(k, r);
      continue;
    }
    if (r.sourceLine === null) controlFail(`a ${r.section} row has no source line`);
    const k = `${r.section}\u0000${r.sourceLine}`;
    if (bySource.has(k)) controlFail(`two output rows come from one ${r.section} line`, r.sourceLine);
    bySource.set(k, r);
  }
  const claim = (section: SectionType, line: number, alias: string, types: string[]): IbkrOutputRow => {
    const r = bySource.get(`${section}\u0000${line}`);
    if (!r) controlFail(`a ${section} line produced no row`, line);
    if (r.accountAlias !== alias || r.portfolio !== portfolioOf.get(alias)) controlFail(`a ${section} row is in the wrong account`, line);
    if (!types.includes(r.transaction_type)) controlFail(`a ${section} row has unexpected type ${r.transaction_type}`, line);
    claimed.add(r);
    return r;
  };

  type Day = { alias: string; date: string; exact: Decimal; float: number; events: number; firstLine: number };
  const days = new Map<string, Day>();
  const exactTotals = new Map<string, Decimal>();
  const floatTotals = new Map<string, number>();
  let dataLines = 0;

  for (const b of blocks) {
    const names = SECTION_FIELDS[b.type];
    const caGroups = new Map<string, number[]>();
    for (const row of b.rows) {
      dataLines++;
      const f = Object.fromEntries(names.map((n, i) => [n, row.fields[i]]));
      const alias = f.AccountAlias;
      const a = acc(alias, row.line);
      a.lines[b.type]++;
      if (b.type === 'Trades') {
        if (f.AssetClass === 'CASH' && f.Symbol === 'GBP.USD') {
          if (bySource.has(`Trades\u0000${row.line}`)) controlFail('an excluded GBP.USD line produced a row', row.line);
          a.trades.excludedGbpUsd++;
        } else {
          claim('Trades', row.line, alias, ['BUY', 'SELL']);
          a.trades.rows++;
        }
      } else if (b.type === 'CashTxn') {
        claim('CashTxn', row.line, alias, ['DIV', 'INT', 'OTR', 'DEP', 'WIT']);
        a.cashTransactions.rows++;
      } else if (b.type === 'Transfers') {
        claim('Transfers', row.line, alias, ['TIN', 'TOT']);
        a.transfers.rows++;
      } else if (b.type === 'CorporateActions') {
        const g = `${alias}\u0000${f.ActionID}`;
        if (!caGroups.has(g)) caGroups.set(g, []);
        caGroups.get(g)!.push(row.line);
      } else {
        // ForexPL
        if (f.LevelOfDetail !== 'TRANSACTION') {
          controlFail(`unexpected Forex P/L level of detail "${f.LevelOfDetail}"; only TRANSACTION is expected`, row.line);
        }
        const t = f.DateTime.trim();
        const date = t.includes(';') ? t.slice(0, t.indexOf(';')) : t;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) controlFail('a Forex P/L line has no calendar date', row.line);
        let exact: Decimal;
        try { exact = decimalFromText(f['RealizedP/L']); } catch { controlFail('a Forex P/L amount is not a plain number', row.line); }
        const float = numberFromText(f['RealizedP/L'], 'RealizedP/L', row.line);
        const k = `${alias}\u0000${date}`;
        if (!days.has(k)) days.set(k, { alias, date, exact: ZERO, float: 0, events: 0, firstLine: row.line });
        const d = days.get(k)!;
        d.exact = decimalAdd(d.exact, exact);
        d.float += float; // file order, as the workbook's List.Sum
        d.events++;
        a.forexPl.events++;
        exactTotals.set(alias, decimalAdd(exactTotals.get(alias) ?? ZERO, exact));
        floatTotals.set(alias, (floatTotals.get(alias) ?? 0) + float);
      }
    }
    for (const [g, lines] of caGroups) {
      const alias = g.slice(0, g.indexOf('\u0000'));
      if (lines.length !== 2) controlFail('a corporate action does not have exactly two lines', lines[0]);
      const spl = lines.map((l) => bySource.get(`CorporateActions\u0000${l}`)).filter((r): r is IbkrOutputRow => !!r);
      if (spl.length !== 1) controlFail('a corporate action did not produce exactly one split row', lines[0]);
      claim('CorporateActions', spl[0].sourceLine!, alias, ['SPL']);
      const a = acc(alias, lines[0]);
      a.corporateActions.actions++;
      a.corporateActions.splRows++;
    }
  }

  // Forex P/L days against the FXM rows: one-to-one, right account and day.
  const usedFxm = new Set<IbkrOutputRow>();
  for (const [k, d] of days) {
    const a = per.get(d.alias)!;
    a.forexPl.days++;
    const r = fxmRows.get(k);
    if (d.float === 0) {
      if (r) controlFail(`an FX gain/loss row was written for ${d.date}, whose total is zero`, d.firstLine);
      if (!decimalIsZero(d.exact)) controlFail(`the Forex P/L lines of ${d.date} total ${decimalToString(d.exact)}, but no FX gain/loss row was written`, d.firstLine);
      a.forexPl.zeroDays++;
      a.forexPl.zeroDayEvents += d.events;
      continue;
    }
    if (!r) controlFail(`no FX gain/loss row for ${d.date}`, d.firstLine);
    if (r.portfolio !== a.portfolio || r.transaction_type !== 'FXM' || r.date_time.slice(0, 10) !== d.date) {
      controlFail(`the FX gain/loss row for ${d.date} is in the wrong account or day`, d.firstLine);
    }
    const n = FXM_NOTE_RE.exec(r.notes);
    if (!n || Number(n[1]) !== d.events) controlFail(`the FX gain/loss row for ${d.date} does not count its ${d.events} events`, d.firstLine);
    if (r.cash_value !== d.float || r.price !== d.float) {
      controlFail(`the FX gain/loss value for ${d.date} is not the workbook's sum of its lines`, d.firstLine);
    }
    usedFxm.add(r);
    a.forexPl.fxmRows++;
    a.forexPl.fxmEvents += Number(n[1]);
    a.forexPl.floatFxmTotal += r.cash_value as number; // output order, as the adapter's own control
  }
  for (const r of fxmRows.values()) if (!usedFxm.has(r)) controlFail(`an FX gain/loss row for ${r.date_time.slice(0, 10)} has no Forex P/L lines`);

  // Every non-FXM output row was claimed by exactly one input line.
  for (const r of bySource.values()) if (!claimed.has(r)) controlFail(`a ${r.section} row does not correspond to an input line`, r.sourceLine);

  for (const [alias, a] of per) {
    // Exact decimal: all events = the days written as FXM rows (zero days are exactly zero).
    let fxmExact = ZERO;
    for (const d of days.values()) if (d.alias === alias && d.float !== 0) fxmExact = decimalAdd(fxmExact, d.exact);
    const total = exactTotals.get(alias) ?? ZERO;
    if (!decimalEquals(total, fxmExact)) {
      controlFail(`Forex P/L total ${decimalToString(total)} does not equal the FX gain/loss rows' total ${decimalToString(fxmExact)}`);
    }
    if (a.forexPl.fxmEvents + a.forexPl.zeroDayEvents !== a.forexPl.events) controlFail('Forex P/L events are not each counted once');
    if (a.trades.rows + a.trades.excludedGbpUsd !== a.lines.Trades ||
        a.cashTransactions.rows !== a.lines.CashTxn || a.transfers.rows !== a.lines.Transfers ||
        a.corporateActions.splRows * 2 !== a.lines.CorporateActions || a.forexPl.events !== a.lines.ForexPL) {
      controlFail('the line counts do not balance');
    }
    a.forexPl.exactTotal = decimalToString(total);
    a.forexPl.exactFxmTotal = decimalToString(fxmExact);
    a.forexPl.floatForexPlTotal = floatTotals.get(alias) ?? 0;
  }

  const outputRows = rows.length;
  const explained = [...per.values()].reduce((n, a) =>
    n + a.trades.rows + a.cashTransactions.rows + a.transfers.rows + a.corporateActions.splRows + a.forexPl.fxmRows, 0);
  if (explained !== outputRows) controlFail(`${outputRows} rows were produced but ${explained} are explained by input lines`);

  return {
    accounts: accounts.filter((x) => per.has(x.alias)).map((x) => per.get(x.alias)!),
    dataLines,
    outputRows,
  };
}
