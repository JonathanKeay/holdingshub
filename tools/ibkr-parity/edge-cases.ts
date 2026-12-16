// Synthetic IBKR Flex report of numerical edge cases (broker ingestion step 2,
// batch 2a). DEV only. Purpose: establish, from the real Excel workbook, how
// Excel writes numbers the 2026 report did not cover, and Text.From / List.Sum
// behaviour, in one workbook run.
//
//   make:    npx tsx tools/ibkr-parity/edge-cases.ts make --accounts <accounts.json> --out <file.csv>
//   analyse: npx tsx tools/ibkr-parity/edge-cases.ts analyse --report <file.csv> --accounts <accounts.json> \
//                --excel <excel.csv> [--excel-narrow <excel-narrow-columns.csv>]
//
// All amounts, tickers and descriptions are invented. The workbook only
// accepts its real account aliases, so they are read from accounts.json
// (outside Git) and the generated file must stay in the evidence store.

import { readFileSync, writeFileSync } from 'node:fs';
import { parse as parseCsv } from 'csv-parse/sync';
import {
  computeIbkrRows, excelCsvNumberText, textFromIsProven, UnverifiedNumberFormat, IBKR_OUTPUT_COLUMNS,
  TRADES_FIELDS, FOREXPL_FIELDS, CASHTXN_FIELDS, TRANSFERS_FIELDS, CORPORATE_ACTIONS_FIELDS,
  type IbkrAccount,
} from '../../src/lib/ingest/adapters/ibkr';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

// ------------------------------------------------------------ the cases
// "Other Fees" cash rows with FXRateToBase 1 write the value twice, as price
// (= Amount) and cash_value (= Amount × 1), with either sign.
const OTHER_FEES: [string, string, string][] = [
  // id, Amount text, what it tests
  ['N01', '-1.23456789', 'negative, 10 characters without the sign'],
  ['N02', '-1.234567891', 'negative, 11 characters without the sign'],
  ['N03', '-12.34567891', 'negative, 11 characters, 2 integer digits'],
  ['N04', '-123.456789123', 'negative needing shortening'],
  ['N05', '-12345.678912', 'negative, 5 integer digits, needing shortening'],
  ['N06', '-0.123456789', 'negative below 1, 11 characters'],
  ['N07', '-0.000123456789', 'negative, small, needing shortening'],
  ['N08', '-9.9999999999', 'negative, rounding carry'],
  ['N09', '-1234567.891', 'negative, 7 integer digits'],
  ['N10', '-0.00001', 'negative, small (scientific?)'],
  ['S01', '0.0001', 'small, 3 leading zeros'],
  ['S02', '0.00001', 'small, 4 leading zeros (scientific?)'],
  ['S03', '0.000012345', 'small, 4 leading zeros, several digits'],
  ['S04', '0.0000001', 'small, 6 leading zeros'],
  ['S05', '0.0000000001', 'very small'],
  ['S06', '0.000123456789012', 'small needing shortening'],
  ['S07', '0.0123456789012', 'below 1, 1 leading zero, needing shortening'],
  ['S08', '0.123456789012', 'below 1, needing shortening'],
  ['S09', '0.00099999999999', 'small, rounding carry'],
  ['L01', '123456.789', '6 integer digits'],
  ['L02', '1234567.891234', '7 integer digits, needing shortening'],
  ['L03', '12345678901', '11 integer digits'],
  ['L04', '123456789012', '12 integer digits (scientific?)'],
  ['L05', '99999999999.5', 'rounding carry to 12 digits'],
  ['L06', '1234567890123456', '16 digits'],
  ['L07', '100000', 'round 6-digit number'],
  ['L08', '99999.999999', 'carry from 5 to 6 integer digits'],
  ['R01', '1.23456789012', '1 integer digit, needing shortening'],
  ['R02', '12.3456789012', '2 integer digits, needing shortening'],
  ['R03', '9.99999999999', 'carry from 1 to 2 integer digits'],
  ['H01', '123.45678905', 'half-way at the cut'],
  ['H02', '123.45678915', 'half-way at the cut'],
  ['H03', '123.45678925', 'half-way at the cut'],
  ['H04', '123.45678935', 'half-way at the cut'],
  ['H05', '1234.5678905', 'half-way at the cut, 4 integer digits'],
  ['H06', '12345.678905', 'half-way at the cut, 5 integer digits'],
  ['H07', '1.2345678905', 'half-way, 1 integer digit'],
  ['H08', '0.1234567895', 'half-way, below 1'],
  ['H09', '-123.45678905', 'half-way, negative'],
  ['H10', '2.5', 'plain half'],
  ['D01', '1.23456789012345678', 'more than 15 significant digits'],
  ['D02', '123.456789012345678', 'more than 15 significant digits'],
  ['D03', '0.1', 'simple decimal'],
];

// Computed values (Amount × FXRateToBase), giving floating-point residue.
const COMPUTED: [string, string, string, string][] = [
  ['C01', '0.1', '3', 'computed 0.30000000000000004'],
  ['C02', '-0.1', '3', 'computed, negative residue'],
  ['C03', '3', '0.1', 'computed 0.30000000000000004 (other order)'],
  ['C04', '1234.5678', '0.79123', 'computed, 3 integer digits'],
  ['C05', '-1234.5678', '0.79123', 'computed, negative, 3 integer digits'],
  ['C06', '0.07', '100', 'computed 7.000000000000001'],
];

// Trades: the same questions in the quantity, price, fee and fxrate columns.
const TRADES: [string, Record<string, string>, string][] = [
  ['T01', { Quantity: '1234567.891234', TradePrice: '0.000012345', IBCommission: '-12345.678912', FXRateToBase: '1.234567891234', NetCash: '-1' }, 'edge values in other columns'],
  ['T02', { Quantity: '0.5', TradePrice: '123456789012', IBCommission: '-0.00001', FXRateToBase: '0.1', NetCash: '-3' }, 'large price, small fee, computed 0.30000000000000004'],
  ['T03', { Quantity: '-3', TradePrice: '33.33333333333333', IBCommission: '-1.2345678905', FXRateToBase: '0.79123', NetCash: '123456.789' }, 'SELL, half-way fee, computed large cash value'],
];

// Forex P/L days: List.Sum behaviour, residue, exact zero, tiny totals.
const FX_DAYS: [string, string[], string][] = [
  ['F01', ['0.1', '0.2', '-0.3'], 'residue 5.55e-17 (row kept?) or exactly zero (row omitted?)'],
  ['F02', ['0.1', '0.2'], 'sum 0.30000000000000004'],
  ['F03', ['0.0000001'], 'tiny total'],
  ['F04', ['1234.5', '-1234.5'], 'exact zero: row omitted'],
  ['F05', ['0.1', '0.1', '0.1', '0.1', '0.1', '0.1', '0.1', '0.1', '0.1', '0.1'], 'ten times 0.1 (0.9999999999999999 if added in order)'],
  ['F06', ['-1.23456789', '-0.000000001'], 'negative total, 11 characters'],
];

// Corporate actions: split factors and Text.From in notes.
const SPLITS: [string, string, string, string][] = [
  ['A01', '-3', '1', 'factor 1/3; Text.From of integers'],
  ['A02', '-7.5', '2.25', 'factor 0.3; Text.From of decimals'],
  ['A03', '-1', '1234567.891', 'large factor; Text.From of a large number'],
  ['A04', '-0.000012345', '1', 'huge factor; Text.From of a small number'],
];

// Transfers: computed prices.
const TRANSFERS: [string, Record<string, string>, string][] = [
  ['X01', { Type: 'INTERCOMPANY', Quantity: '3', PositionAmount: '100' }, 'price 33.333333333333336'],
  ['X02', { Type: 'ISA_UK', Quantity: '-7', PositionAmount: '-1000' }, 'price 142.85714285714286'],
  ['X03', { Type: 'INTERNAL', Quantity: '0', PositionAmount: '0', CashTransfer: '-0.000012345' }, 'small cash transfer'],
];

// ------------------------------------------------------------ make

const q = (fields: string[]) => fields.map((f) => `"${f.replace(/"/g, '""')}"`).join(',');
const section = (fields: string[], rows: Record<string, string>[]) => [q(fields), ...rows.map((r) => q(fields.map((f) => r[f] ?? '')))];

function isoDay(n: number): string {
  const d = new Date(Date.UTC(2025, 0, 2));
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function make(accounts: IbkrAccount[]): string {
  const isa = accounts.find((a) => a.portfolio === 'IBKR ISA STK');
  const trd = accounts.find((a) => a.portfolio === 'IBKR TRD STK');
  if (!isa || !trd) throw new Error('accounts.json must map both IBKR ISA STK and IBKR TRD STK');
  let day = 0;
  const cash: Record<string, string>[] = [];
  for (const [id, amount] of OTHER_FEES) {
    cash.push({ AccountAlias: isa.alias, Symbol: '--', Type: 'Other Fees', 'Date/Time': isoDay(day++), Multiplier: '1', Amount: amount, FXRateToBase: '1', CurrencyPrimary: 'GBP', AssetClass: '', Description: `EDGE-${id}`, TradeID: '' });
  }
  for (const [id, amount, fx] of COMPUTED) {
    cash.push({ AccountAlias: isa.alias, Symbol: '--', Type: 'Other Fees', 'Date/Time': isoDay(day++), Multiplier: '1', Amount: amount, FXRateToBase: fx, CurrencyPrimary: 'USD', AssetClass: '', Description: `EDGE-${id}`, TradeID: '' });
  }
  const trades = TRADES.map(([id, v], k) => ({
    AccountAlias: isa.alias, Symbol: `ZZEDGE${id}`, 'Buy/Sell': Number(v.Quantity) < 0 ? 'SELL' : 'BUY', DateTime: `${isoDay(day++)};1${k}:00:00`,
    AssetClass: 'STK', Description: `EDGE-${id}`, TradeID: `99000${k + 1}`, ...v,
  }));
  const fx: Record<string, string>[] = [];
  for (const [, values] of FX_DAYS) {
    const d = isoDay(day++);
    values.forEach((v, k) => fx.push({ AccountAlias: isa.alias, ReportDate: d, FunctionalCurrency: 'GBP', FXCurrency: 'USD', ActivityDescription: 'EDGE', DateTime: `${d};0${k % 10}:00:00`, Quantity: '1', Proceeds: '1', Cost: '1', 'RealizedP/L': v, Code: '', LevelOfDetail: 'TRANSACTION' }));
  }
  const ca: Record<string, string>[] = [];
  SPLITS.forEach(([id, oldQty, newQty], k) => {
    const d = isoDay(day++);
    const leg = (sym: string, qty: string, t: number) => ({ AccountAlias: trd.alias, CurrencyPrimary: 'USD', AssetClass: 'STK', Symbol: sym, Description: `EDGE-${id}`, Conid: `${9100 + k}`, ISIN: '', 'Report Date': d, 'Date/Time': `${d};20:25:00`, ActionDescription: 'EDGE SPLIT', Amount: '0', Proceeds: '0', Value: '0', Quantity: qty, CostBasis: '0', FifoPnlRealized: '0', Code: '', Type: 'RS', TransactionID: `${9200 + 2 * k + t}`, ActionID: `${9300 + k}`, LevelOfDetail: 'DETAIL' });
    ca.push(leg(`ZZEDGE${id}.OLD`, oldQty, 0), leg(`ZZEDGE${id}`, newQty, 1));
  });
  const xfers = TRANSFERS.map(([id, v]) => ({
    AccountAlias: trd.alias, Symbol: `ZZEDGE${id}`, DateTime: `${isoDay(day++)};09:00:00`, FXRateToBase: '1', CurrencyPrimary: 'GBP', AssetClass: 'STK',
    Description: `EDGE-${id}`, CashTransfer: '0', Multiplier: '1', PositionAmountInBase: '0', ...v,
  }));
  const lines = [
    ...section(TRADES_FIELDS, trades), ...section(FOREXPL_FIELDS, fx), ...section(CORPORATE_ACTIONS_FIELDS, []),
    ...section(CASHTXN_FIELDS, cash), ...section(TRANSFERS_FIELDS, []),
    ...section(TRADES_FIELDS, []), ...section(FOREXPL_FIELDS, []), ...section(CORPORATE_ACTIONS_FIELDS, ca),
    ...section(CASHTXN_FIELDS, []), ...section(TRANSFERS_FIELDS, xfers),
  ];
  return lines.join('\n') + '\n';
}

// ------------------------------------------------------------ analyse

function readExcel(path: string): string[][] {
  const rec: string[][] = parseCsv(readFileSync(path, 'utf8'), { bom: true });
  if (rec[0].slice(0, 10).join(',') !== IBKR_OUTPUT_COLUMNS.join(',')) throw new Error(`unexpected header in ${path}`);
  // Completely empty rows at the very end (left over in the sheet's used range) are ignored.
  const body = rec.slice(1);
  let end = body.length;
  while (end > 0 && body[end - 1].every((v) => v === '')) end--;
  return body.slice(0, end).map((r) => r.slice(0, 10));
}

function ruleText(v: number | null): string {
  try { return excelCsvNumberText(v); } catch (e) { if (e instanceof UnverifiedNumberFormat) return 'STOP'; throw e; }
}

function analyse(reportPath: string, accounts: IbkrAccount[], excelPath: string, narrowPath?: string) {
  const { rows } = computeIbkrRows(readFileSync(reportPath), accounts);
  const excel = readExcel(excelPath);
  const narrow = narrowPath ? readExcel(narrowPath) : null;
  const fxmDays = new Map<string, string>(); // date -> case id
  let day = OTHER_FEES.length + COMPUTED.length + TRADES.length;
  for (const [id] of FX_DAYS) fxmDays.set(isoDay(day++), id);
  const idOf = (portfolio: string, type: string, dt: string, notes: string) => {
    const m = /(?:EDGE-|ZZEDGE)([A-Z]\d\d)/.exec(notes);
    return m ? m[1] : type === 'FXM' ? fxmDays.get(dt.slice(0, 10)) ?? '?' : '?';
  };
  const ex = new Map(excel.map((r) => [`${idOf(r[0], r[2], r[3], r[9])}|${r[2]}`, r]));
  const nw = narrow ? new Map(narrow.map((r) => [`${idOf(r[0], r[2], r[3], r[9])}|${r[2]}`, r])) : null;
  const cols = ['quantity', 'price', 'fee', 'fxrate', 'cash_value'] as const;
  const out: string[] = [];
  let agree = 0; let differ = 0; let stops = 0; let widthDiffs = 0;
  for (const r of rows) {
    const id = idOf(r.portfolio, r.transaction_type, r.date_time, r.notes);
    const e = ex.get(`${id}|${r.transaction_type}`);
    if (!e) { out.push(`${id} ${r.transaction_type}: present in native, MISSING in Excel`); continue; }
    ex.delete(`${id}|${r.transaction_type}`);
    if (e[9] !== r.notes) {
      const stopsHere = (r.noteNumbers ?? []).some((n) => !textFromIsProven(n));
      out.push(`${id} notes${stopsHere ? ' (current rule stops: Text.From form not proven)' : '  <-- NOTES DIFFER'}: native "${r.notes}" | Excel "${e[9]}"`);
    }
    cols.forEach((c, k) => {
      const v = r[c] as number | null; const text = e[4 + k]; const rule = ruleText(v);
      const n = nw?.get(`${id}|${r.transaction_type}`)?.[4 + k];
      if (n !== undefined && n !== text) widthDiffs++;
      if (rule === 'STOP') stops++; else if (rule === text) agree++; else differ++;
      if (v === null && text === '') return;
      if (rule !== text || (n !== undefined && n !== text)) {
        out.push(`${id} ${c}: value ${v} | Excel "${text}"${n !== undefined ? ` | narrow "${n}"` : ''} | current rule ${rule === 'STOP' ? 'stops' : `"${rule}"`}${rule !== 'STOP' && rule !== text ? '  <-- RULE DISAGREES' : ''}`);
      }
    });
  }
  for (const [k] of ex) out.push(`${k}: present in Excel, MISSING in native`);
  console.log(out.join('\n'));
  console.log(`\nnumeric cells: current rule agrees ${agree}, disagrees ${differ}, stops ${stops}; narrow-column text differs in ${widthDiffs} cell(s)`);
}

// ------------------------------------------------------------ main

const cmd = process.argv[2];
const accounts: IbkrAccount[] = JSON.parse(readFileSync(arg('accounts') ?? '', 'utf8'));
if (cmd === 'make') {
  const out = arg('out');
  if (!out) throw new Error('--out is required');
  writeFileSync(out, make(accounts), { mode: 0o600, flag: 'wx' });
  console.log(`written ${out}`);
} else if (cmd === 'analyse') {
  analyse(arg('report')!, accounts, arg('excel')!, arg('excel-narrow'));
} else {
  console.error('usage: edge-cases.ts make|analyse …');
  process.exit(2);
}
