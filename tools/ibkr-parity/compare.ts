// IBKR adapter parity comparison (broker ingestion step 2, batch 2a). DEV only.
//
// Compares the native adapter (src/lib/ingest/adapters/ibkr.ts) with the
// Excel workbook's saved CSV for the SAME Flex report. No tolerance and no
// rounding: every field must be the same TEXT as Excel wrote it.
//
// Ordering criterion (approved 2026-12-16): the order must be identical,
// except among rows that tie on (date_time, portfolio). Power Query keeps no
// fixed order for ties, so within a tie group the rows must be identical as a
// set, in any order. Differences inside ties are reported separately.
//
// Usage (real reports and outputs stay in the protected evidence store):
//   npx tsx tools/ibkr-parity/compare.ts --report <flex.csv> --accounts <accounts.json> \
//       [--excel <excel-output.csv>] [--out <details.json>]
//
//   accounts.json: [{ "alias": "<AccountAlias>", "portfolio": "IBKR ISA STK" }, …]
//   (kept outside Git; account identifiers never go into the repository).
//
// Printed output contains counts and categories only, no account aliases;
// row-level details (with values) go to --out, inside the evidence store.

import { readFileSync, writeFileSync } from 'node:fs';
import { parse as parseCsv } from 'csv-parse/sync';
import {
  parseIbkrFlexReport, IBKR_OUTPUT_COLUMNS, IbkrReportError, type IbkrAccount,
} from '../../src/lib/ingest/adapters/ibkr';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

function readExcelCsv(path: string): { rows: string[][]; bom: boolean; crlf: boolean; extraColumns: number } {
  const buf = readFileSync(path);
  const bom = buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const crlf = buf.includes('\r\n');
  const records: string[][] = parseCsv(buf.toString('utf8'), { bom: true, relax_column_count: false });
  // Excel writes every column of the sheet's used range. Extra trailing
  // columns are accepted only when their header and every value are empty.
  const extra = records[0].length - IBKR_OUTPUT_COLUMNS.length;
  if (extra < 0) throw new Error('Excel output has fewer than 10 columns');
  const nonEmpty = records.filter((r) => r.slice(IBKR_OUTPUT_COLUMNS.length).some((v) => v !== '')).length;
  if (nonEmpty > 0) throw new Error(`Excel output has ${extra} extra column(s) with content on ${nonEmpty} line(s)`);
  if (records[0].slice(0, 10).join(',') !== IBKR_OUTPUT_COLUMNS.join(',')) {
    throw new Error(`Excel output header is not the 10 expected columns: ${JSON.stringify(records[0])}`);
  }
  // Excel also writes rows of the sheet's used range below the table, left
  // over from earlier, longer contents. Only completely empty rows at the
  // very end are accepted; an empty row anywhere else is a difference.
  const body = records.slice(1);
  let end = body.length;
  while (end > 0 && body[end - 1].every((v) => v === '')) end--;
  if (end < body.length) console.log(`note: Excel output ends with ${body.length - end} completely empty row(s) (ignored)`);
  return { rows: body.slice(0, end).map((r) => r.slice(0, 10)), bom, crlf, extraColumns: extra };
}

type Group = { key: string; rows: string[][]; start: number };

/** Consecutive rows sharing (date_time, portfolio). */
function tieGroups(rows: string[][]): Group[] {
  const out: Group[] = [];
  rows.forEach((r, i) => {
    const key = `${r[3]}\u0001${r[0]}`;
    const last = out[out.length - 1];
    if (last && last.key === key) last.rows.push(r); else out.push({ key, rows: [r], start: i });
  });
  return out;
}

const line = (r: string[]) => r.join('\u0001');

function main() {
  const reportPath = arg('report');
  const accountsPath = arg('accounts');
  if (!reportPath || !accountsPath) {
    console.error('usage: compare.ts --report <flex.csv> --accounts <accounts.json> [--excel <excel.csv>] [--out <details.json>]');
    process.exit(2);
  }
  const accounts: IbkrAccount[] = JSON.parse(readFileSync(accountsPath, 'utf8'));
  let native;
  try {
    native = parseIbkrFlexReport(readFileSync(reportPath), accounts);
  } catch (e) {
    if (e instanceof IbkrReportError) { console.log(`ADAPTER REFUSED THE REPORT: ${e.code}: ${e.message}`); process.exit(1); }
    throw e;
  }
  const { rows, structure, controls } = native;
  const label = (a: string | null) => (a === null ? '(no rows)' : accounts.find((x) => x.alias === a)?.portfolio ?? '(unmapped)');

  console.log('== Native adapter');
  console.log(`rows: ${rows.length}`);
  console.log(`section sets: ${structure.sectionSets.map((s) => label(s.alias)).join(', ')}`);
  console.log(`expected accounts not observed: ${structure.expectedAliasesNotObserved.map(label).join(', ') || 'none'}`);
  console.log(`rows per portfolio/type: ${JSON.stringify(controls.rowCounts)}`);
  console.log(`excluded GBP.USD trades: ${controls.excludedGbpUsdTrades}; Forex P/L TRANSACTION rows: ${controls.forexPlTransactionRows}`);
  for (const p of Object.keys({ ...controls.forexPlTotal, ...controls.fxmTotal })) {
    const a = controls.forexPlTotal[p] ?? 0; const b = controls.fxmTotal[p] ?? 0;
    console.log(`FX control ${p}: Forex P/L total ${a} | FXM total ${b} | identical: ${a === b}`);
  }

  const excelPath = arg('excel');
  if (!excelPath) return;
  const excel = readExcelCsv(excelPath);
  const nat = rows.map((r) => r.csv);
  const details: Record<string, unknown> = { report: reportPath, excel: excelPath };
  console.log('\n== Excel output');
  console.log(`rows: ${excel.rows.length}; byte-order mark: ${excel.bom}; CRLF: ${excel.crlf}; empty trailing columns: ${excel.extraColumns}`);

  // 1. Coverage: counts per portfolio and type.
  const count = (list: string[][]) => list.reduce<Record<string, number>>((m, r) => { const k = `${r[0]} ${r[2]}`; m[k] = (m[k] ?? 0) + 1; return m; }, {});
  const nc = count(nat); const ec = count(excel.rows);
  const countDiffs = [...new Set([...Object.keys(nc), ...Object.keys(ec)])].filter((k) => nc[k] !== ec[k]).map((k) => ({ k, native: nc[k] ?? 0, excel: ec[k] ?? 0 }));
  console.log(`\n[coverage] rows ${nat.length} vs ${excel.rows.length}; per portfolio/type counts identical: ${countDiffs.length === 0}`);
  countDiffs.forEach((d) => console.log(`  ${d.k}: native ${d.native}, excel ${d.excel}`));
  details.countDiffs = countDiffs;

  // 2. Exact text in all 10 fields (account mapping, values, precision, notes), independent of order.
  const pool = new Map<string, number>();
  excel.rows.forEach((r) => pool.set(line(r), (pool.get(line(r)) ?? 0) + 1));
  const unmatched: string[][] = [];
  for (const r of nat) { const c = pool.get(line(r)) ?? 0; if (c > 0) pool.set(line(r), c - 1); else unmatched.push(r); }
  const leftExcel: string[][] = [...pool.entries()].flatMap(([k, c]) => Array.from({ length: c }, () => k.split('\u0001')));
  const fieldDiffs: Record<string, number> = {};
  const diffRows: unknown[] = [];
  for (const r of unmatched) {
    const cand = leftExcel.find((e) => e[0] === r[0] && e[2] === r[2] && e[3] === r[3] && e[9] === r[9]);
    const fields = cand ? IBKR_OUTPUT_COLUMNS.filter((_, i) => cand[i] !== r[i]) : ['(no Excel row with this identity)'];
    fields.forEach((f) => { fieldDiffs[f] = (fieldDiffs[f] ?? 0) + 1; });
    diffRows.push({ native: r, excel: cand ?? null, fields });
  }
  console.log(`[text] native rows identical in all 10 fields to an Excel row: ${nat.length - unmatched.length}/${nat.length}; Excel rows unmatched: ${leftExcel.length}`);
  if (unmatched.length) console.log(`  differing fields: ${JSON.stringify(fieldDiffs)}`);
  details.textDiffs = diffRows;

  // 3. Ordering, with ties allowed to differ.
  const gn = tieGroups(nat); const ge = tieGroups(excel.rows);
  let groupOrderOk = gn.length === ge.length;
  let tieReorders = 0; let multiRowGroups = 0; const orderProblems: unknown[] = [];
  for (let i = 0; i < Math.min(gn.length, ge.length); i++) {
    const a = gn[i]; const b = ge[i];
    if (a.rows.length > 1) multiRowGroups++;
    const sa = a.rows.map(line).sort().join('\n'); const sb = b.rows.map(line).sort().join('\n');
    if (a.key !== b.key || sa !== sb) {
      groupOrderOk = false;
      if (orderProblems.length < 20) orderProblems.push({ group: i, nativeStart: a.start, excelStart: b.start });
      continue;
    }
    if (a.rows.map(line).join('\n') !== b.rows.map(line).join('\n')) tieReorders++;
  }
  console.log(`[ordering] (date_time, portfolio) groups: native ${gn.length}, Excel ${ge.length}; groups with tied rows: ${multiRowGroups}`);
  console.log(`  order identical outside ties: ${groupOrderOk}; tie groups in a different order (accepted): ${tieReorders}`);
  details.orderProblems = orderProblems;

  // 4. Duplicates within each side (information).
  const dup = (l: string[][]) => l.length - new Set(l.map(line)).size;
  console.log(`[duplicates] identical rows within native: ${dup(nat)}; within Excel: ${dup(excel.rows)}`);

  // 5. FX: FXM per portfolio and day, exact text.
  const fxm = (l: string[][]) => new Map(l.filter((r) => r[2] === 'FXM').map((r) => [`${r[0]} ${r[3]}`, r[8]]));
  const fn = fxm(nat); const fe = fxm(excel.rows);
  const fxmDiffs = [...new Set([...fn.keys(), ...fe.keys()])].filter((k) => fn.get(k) !== fe.get(k));
  console.log(`[FX] FXM days native ${fn.size}, Excel ${fe.size}; days differing: ${fxmDiffs.length}`);
  details.fxmDiffs = fxmDiffs.map((k) => ({ day: k, native: fn.get(k) ?? null, excel: fe.get(k) ?? null }));

  // 6. Keys (native only).
  const idKeys = rows.filter((r) => r.keyKind === 'id').map((r) => `${r.portfolio} ${r.key}`);
  const ctKeys = rows.filter((r) => r.keyKind === 'content').map((r) => `${r.portfolio} ${r.key}`);
  console.log(`[keys] duplicate ID keys within a portfolio: ${idKeys.length - new Set(idKeys).size}; content-key twins: ${ctKeys.length - new Set(ctKeys).size}`);

  const ok = countDiffs.length === 0 && nat.length === excel.rows.length && unmatched.length === 0 && leftExcel.length === 0 && groupOrderOk;
  console.log(`\nRESULT: ${ok ? `PARITY (every field identical as text; order identical except ${tieReorders} accepted tie group(s))` : 'DIFFERENCES FOUND (see above and the details file)'}`);
  const out = arg('out');
  if (out) { writeFileSync(out, JSON.stringify(details, null, 2), { mode: 0o600 }); console.log(`details: ${out}`); }
  process.exit(ok ? 0 : 1);
}

main();
