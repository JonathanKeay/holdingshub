// IBKR "HoldingsHub Control" report parser — broker ingestion step 4, Step 2
// (synthetic reports only; docs/BROKER-INGESTION-DESIGN.md §17).

import { describe, it, expect } from 'vitest';
import { parseIbkrControlReport } from '@/lib/ingest/adapters/ibkrControlReport';
import { IbkrReportError } from '@/lib/ingest/adapters/ibkr';
import { controlLines, controlBytes, CONTROL_ACCOUNTS, D } from './ibkrControlFixtures';
import { ISA_NO, TRD_NO } from './ibkrFixtures';

const good = () => controlLines(CONTROL_ACCOUNTS(), { date: D });
const bytesOf = (lines: string[]) => Buffer.from(lines.join('\n'), 'utf8');
function code(lines: string[] | Buffer): string {
  try {
    parseIbkrControlReport(Array.isArray(lines) ? bytesOf(lines) : lines);
  } catch (e) {
    expect(e).toBeInstanceOf(IbkrReportError);
    return (e as IbkrReportError).code;
  }
  return 'accepted';
}
/** Replace the first line containing `find` by `replace(line)`. */
const edit = (lines: string[], find: string, replace: (l: string) => string | null) => {
  const i = lines.findIndex((l) => l.includes(find));
  if (i < 0) throw new Error(`no line with ${find}`);
  const out = [...lines];
  const r = replace(out[i]);
  if (r === null) out.splice(i, 1); else out[i] = r;
  return out;
};

describe('parseIbkrControlReport: the accepted layout', () => {
  it('reads every account, section and figure as IBKR wrote it', () => {
    const r = parseIbkrControlReport(controlBytes(CONTROL_ACCOUNTS(), { date: D }));
    expect(r.header).toMatchObject({ queryName: 'HoldingsHub Control', date: D, generated: '2026-04-01;09:00:10', unexplained: ['3', '100', '100'] });
    expect(r.accounts.map((a) => a.account)).toEqual([ISA_NO, TRD_NO]);
    const trd = r.accounts[1];
    expect(trd.cash.base).toMatchObject({ starting: '170', ending: '72.56' });
    expect(trd.cash.currencies.USD).toMatchObject({ starting: '200', ending: '78.2' });
    expect(trd.fxBalances.functional).toBe('GBP');
    expect(trd.fxBalances.rows.map((x) => [x.currency, x.quantity, x.costBasis])).toEqual([['GBP', '10', '-10'], ['USD', '78.2', '-60']]);
    expect(trd.positions).toEqual([expect.objectContaining({ symbol: 'ACME', currency: 'USD', quantity: '10', side: 'Long' })]);
    expect(r.accounts[0].fxBalances).toEqual({ functional: null, rows: [] });
    expect(trd.sections).toEqual({ CRTT: { rows: 3, eosTotal: '0' }, POST: { rows: 1, eosTotal: '0' }, FXPO: { rows: 2, eosTotal: '0' } });
  });
  it('tolerates one final line break and a byte-order mark, as for v2', () => {
    expect(code(controlBytes(CONTROL_ACCOUNTS(), { date: D, finalLineBreak: true }))).toBe('accepted');
    expect(code(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), controlBytes(CONTROL_ACCOUNTS(), { date: D })]))).toBe('accepted');
  });
});

describe('parseIbkrControlReport: anything else stops', () => {
  it.each([
    ['empty', () => Buffer.alloc(0), 'IBKR.ControlEmpty'],
    ['invalid UTF-8', () => Buffer.from([0x22, 0xff, 0x22]), 'IBKR.ControlInvalidEncoding'],
    ['not a control report (no BOF)', () => bytesOf(good().slice(1)), 'IBKR.ControlNotControlReport'],
    ['the v2 query instead (swapped ids)', () => bytesOf(edit(good(), 'BOF', (l) => l.replace('HoldingsHub Control', 'HoldingsHub Export v2'))), 'IBKR.ControlWrongQuery'],
    ['a period of more than one day', () => bytesOf(edit(good(), 'BOF', (l) => l.replace(`"${D}","${D}"`, `"2026-03-30","${D}"`))), 'IBKR.ControlNotSingleDay'],
    ['an invalid date', () => bytesOf(edit(good(), 'BOF', (l) => l.replaceAll(D, '2026-02-30'))), 'IBKR.ControlInvalidPeriod'],
    ['an invalid generation time', () => bytesOf(edit(good(), 'BOF', (l) => l.replace('2026-04-01;09:00:10', '2026-04-01 09:00'))), 'IBKR.ControlInvalidHeader'],
    ['a BOF with the wrong field count', () => bytesOf(edit(good(), 'BOF', (l) => `${l},"x"`)), 'IBKR.ControlInvalidHeader'],
    ['cut off before EOF', () => bytesOf(good().slice(0, -2)), 'IBKR.ControlTruncated'],
    ['content after EOF', () => bytesOf([...good(), '"x"']), 'IBKR.ControlContentAfterEnd'],
    ['sections out of order', () => bytesOf(edit(good(), 'BOS","POST', (l) => l.replace('POST', 'FXPO'))), 'IBKR.ControlSectionOrder'],
    ['a changed column header', () => bytesOf(edit(good(), '"ClientAccountID","CurrencyPrimary","LevelOfDetail"', (l) => l.replace('EndingCash', 'Ending Cash'))), 'IBKR.ControlUnexpectedHeader'],
    ['a section count that does not match (row removed)', () => bytesOf(edit(good(), `"${TRD_NO}","CASH","${D}","GBP","USD"`, () => null)), 'IBKR.ControlSectionCountMismatch'],
    ['a row of another account', () => bytesOf(edit(good(), `"${ISA_NO}","GBP","Currency"`, (l) => l.replace(ISA_NO, TRD_NO))), 'IBKR.ControlRowAccountMismatch'],
    ['an account listed twice', () => bytesOf((() => { const g = good(); const isa = g.slice(1, g.findIndex((l) => l.startsWith('"EOA"')) + 1); return [g[0], ...isa, ...isa, '"EOF"']; })()), 'IBKR.ControlDuplicateAccount'],
    ['an account not closed', () => bytesOf(edit(good(), `"EOA","${ISA_NO}"`, () => `"EOA","${TRD_NO}"`)), 'IBKR.ControlAccountNotClosed'],
    ['no accounts', () => bytesOf([good()[0], '"EOF"']), 'IBKR.ControlNoAccounts'],
    ['a Cash Report row for another day', () => bytesOf(edit(good(), `"${TRD_NO}","USD","Currency"`, (l) => l.replace(`"${D}","${D}"`, `"2026-03-30","2026-03-30"`))), 'IBKR.ControlDateMismatch'],
    ['an Open Positions row for another day', () => bytesOf(edit(good(), '"ACME"', (l) => l.replace(`"${D}"`, '"2026-03-30"'))), 'IBKR.ControlDateMismatch'],
    ['an FX Balances row for another day', () => bytesOf(edit(good(), '"USD","78.2"', (l) => l.replace(`"${D}"`, '"2026-03-30"'))), 'IBKR.ControlDateMismatch'],
    ['no base-currency summary', () => bytesOf(edit(edit(good(), `"${ISA_NO}","BASE_SUMMARY"`, () => null), '"EOS","CRTT","2"', (l) => l.replace('"2"', '"1"'))), 'IBKR.ControlMissingRow'],
    ['a currency row with an FX translation amount', () => bytesOf(edit(good(), `"${TRD_NO}","USD","Currency"`, (l) => l.replace('"200","0","78.2"', '"200","0.1","78.2"'))), 'IBKR.ControlUnexpectedValue'],
    ['a number with a thousands separator', () => bytesOf(edit(good(), `"${TRD_NO}","USD","Currency"`, (l) => l.replace('"200"', '"1,200"'))), 'IBKR.ControlInvalidNumber'],
    ['a blank amount', () => bytesOf(edit(good(), `"${TRD_NO}","USD","Currency"`, (l) => l.replace('"78.2","78.2"', '"","78.2"'))), 'IBKR.ControlInvalidNumber'],
    ['a position whose side disagrees with its quantity', () => bytesOf(edit(good(), '"ACME"', (l) => l.replace('"Long"', '"Short"'))), 'IBKR.ControlUnexpectedValue'],
    ['two rows for one position', () => bytesOf(edit(edit(good(), '"POLB"', (l) => `${l}\n${l}`), '"EOS","POST","1"', (l) => l.replace('"1"', '"2"')).join('\n').split('\n')), 'IBKR.ControlDuplicateRow'],
    ['FX Balances rows with different functional currencies', () => bytesOf(edit(good(), '"USD","78.2"', (l) => l.replace('"GBP","USD"', '"EUR","USD"'))), 'IBKR.ControlUnexpectedValue'],
    ['an FX Balances row that is not a summary', () => bytesOf(edit(good(), '"USD","78.2"', (l) => l.replace('"SUMMARY"', '"DETAIL"'))), 'IBKR.ControlUnexpectedValue'],
  ])('%s', (_name, build, expected) => {
    expect(code(build() as Buffer)).toBe(expected);
  });
});
