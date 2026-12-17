// Batch 2d: the import page's broker-report helpers (src/lib/ingest/brokerImportView.ts).
// Report types, first-line recognition (never restricting the HoldingsHub
// CSV), the Confirm rule, the unresolved-confirm record and outcome wording.

import { describe, it, expect } from 'vitest';
import {
  REPORT_FORMATS, DEFAULT_FORMAT_ID, formatById, firstLineOf, recogniseBrokerReport, csvAdvisory, brokerFileProblem,
  maskAccountNumbers, confirmGate, pendingFromPreview, parsePendingRun, confirmBody, describeConfirmOutcome,
  OUTCOME_GROUPS, reasonText, planView, invalidatePreview, type BrokerFormat, type PendingRun,
} from '@/lib/ingest/brokerImportView';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { isIbkrSectionHeaderLine, isIbkrV2HeaderLine } from '@/lib/ingest/adapters/ibkr';
import type { IbkrPreview } from '@/lib/ingest/ibkrImport';
import { accountSet, trade, cash, fx, xfer, ISA, v2Lines, ISA_NO } from './ibkrFixtures';

const HH_HEADER = 'portfolio,ticker,transaction_type,date_time,quantity,price,fee,fxrate,cash_value,notes';
const IBKR_LINES = accountSet({ Trades: [trade()], CashTxn: [cash()], ForexPL: [fx()], Transfers: [xfer()] });
const IBKR_FIRST = IBKR_LINES[0];
const V2_FIRST = v2Lines([{ account: ISA_NO, rows: {} }], { from: '2026-01-01', to: '2026-01-31' })[0];
const ibkr = formatById('ibkr_flex') as BrokerFormat;

const preview = (over: Partial<IbkrPreview> = {}): IbkrPreview => ({
  status: 'ready', mode: 'preview', runId: '11111111-1111-4111-8111-111111111111', fingerprint: 'fp-1',
  report: { sha256: 'a'.repeat(64), filename: 'report.csv' }, ...over,
});

describe('report types', () => {
  it('the HoldingsHub CSV is the default and the first choice', () => {
    expect(DEFAULT_FORMAT_ID).toBe('holdingshub_csv');
    expect(REPORT_FORMATS[0]).toMatchObject({ id: 'holdingshub_csv', flow: 'csv' });
    expect(formatById('nonsense').id).toBe('holdingshub_csv');
  });
  it('IBKR is a broker entry; each entry has a unique id (Trading 212 is added as one more entry)', () => {
    expect(ibkr).toMatchObject({ flow: 'broker', broker: 'IBKR' });
    expect(new Set(REPORT_FORMATS.map((f) => f.id)).size).toBe(REPORT_FORMATS.length);
    expect(REPORT_FORMATS.map((f) => f.id)).toEqual(['holdingshub_csv', 'ibkr_flex']);
  });
});

describe('first-line recognition', () => {
  it('reads the first line without a byte-order mark, for any line ending', () => {
    expect(firstLineOf('\uFEFFa,b\r\nc')).toBe('a,b');
    expect(firstLineOf('a,b\nc')).toBe('a,b');
    expect(firstLineOf('a,b\rc')).toBe('a,b');
    expect(firstLineOf('only')).toBe('only');
  });
  it('recognises a v2 IBKR report by its header record; an original-format report is recognised but not importable', () => {
    expect(isIbkrV2HeaderLine(V2_FIRST)).toBe(true);
    expect(isIbkrV2HeaderLine(`\uFEFF${V2_FIRST}`)).toBe(true);
    expect(recogniseBrokerReport(V2_FIRST)?.id).toBe('ibkr_flex');
    expect(isIbkrSectionHeaderLine(IBKR_FIRST)).toBe(true);
    expect(isIbkrSectionHeaderLine(`\uFEFF${IBKR_FIRST}`)).toBe(true);
    expect(recogniseBrokerReport(IBKR_FIRST)).toBeNull();
    for (const l of [HH_HEADER, '', 'random text', IBKR_LINES[1]]) {
      expect(isIbkrSectionHeaderLine(l)).toBe(false);
      expect(isIbkrV2HeaderLine(l)).toBe(false);
    }
    expect(ibkr.label).toBe('IBKR Flex report (HoldingsHub Export v2)');
  });
  it('never restricts the HoldingsHub CSV: only an advisory, and only for a positively recognised broker report', () => {
    expect(csvAdvisory(null)).toBeNull();
    expect(csvAdvisory(HH_HEADER)).toBeNull();
    expect(csvAdvisory('Portfolio,Ticker,Type,Date')).toBeNull(); // any other CSV layout: no comment at all
    expect(csvAdvisory('')).toBeNull();
    expect(csvAdvisory(IBKR_FIRST)).toContain('Previewing it as a HoldingsHub CSV is still possible');
    // An original-format report: the advisory names v2 and the Excel/CSV fallback, never the native type.
    expect(csvAdvisory(IBKR_FIRST)).toContain('HoldingsHub Export v2');
    expect(csvAdvisory(IBKR_FIRST)).toContain('Excel workbook');
    expect(csvAdvisory(IBKR_FIRST)).not.toContain('choose "IBKR');
    // A v2 report: the advisory names the IBKR type.
    expect(csvAdvisory(V2_FIRST)).toContain('choose "IBKR Flex report (HoldingsHub Export v2)"');
    expect(csvAdvisory(V2_FIRST)).toContain('Previewing it as a HoldingsHub CSV is still possible');
  });
  it('the IBKR type previews only a file that starts like a v2 IBKR report', () => {
    expect(brokerFileProblem(ibkr, null)).toBeNull();
    expect(brokerFileProblem(ibkr, V2_FIRST)).toBeNull();
    expect(brokerFileProblem(ibkr, HH_HEADER)).toContain('choose "HoldingsHub CSV"');
    // An original-format report cannot be previewed natively: v2, or the Excel/CSV fallback.
    const original = brokerFileProblem(ibkr, IBKR_FIRST)!;
    expect(original).toContain('identifies accounts by alias only');
    expect(original).toContain('HoldingsHub Export v2');
    expect(original).toContain('Excel workbook and import its output as a HoldingsHub CSV');
  });
});

describe('privacy', () => {
  it('shortens full account numbers, nothing else', () => {
    expect(maskAccountNumbers('IBKR ISA STK (U1234567)')).toBe('IBKR ISA STK (U…567)');
    expect(maskAccountNumbers('accounts DU7654321 and F1234567')).toBe('accounts DU…321 and F…567');
    expect(maskAccountNumbers('IBKR TRD STK on 2026-01-02: 123456 units of U2')).toBe('IBKR TRD STK on 2026-01-02: 123456 units of U2');
  });
});

describe('the Confirm rule', () => {
  const pending = { runId: 'x' } as PendingRun;
  it('enabled only for a ready plan with run id and fingerprint, nothing in flight, nothing unresolved', () => {
    expect(confirmGate(preview(), { busy: false, pending: null })).toEqual({ enabled: true, reason: null });
    expect(confirmGate(null, { busy: false, pending: null }).enabled).toBe(false);
    expect(confirmGate(preview(), { busy: true, pending: null }).enabled).toBe(false);
    expect(confirmGate(preview({ runId: null }), { busy: false, pending: null }).enabled).toBe(false);
    expect(confirmGate(preview({ fingerprint: null }), { busy: false, pending: null }).enabled).toBe(false);
  });
  it('disabled while review items, holds or blocks remain, for a refused report and for pending assets', () => {
    for (const status of ['held', 'blocked', 'stopped', 'needs_assets'] as const) {
      const g = confirmGate(preview({ status }), { busy: false, pending: null });
      expect(g.enabled).toBe(false);
      expect(g.reason).toBeTruthy();
    }
    expect(confirmGate(preview({ status: 'held' }), { busy: false, pending: null }).reason).toContain('until none remain');
  });
  it('disabled while an earlier confirm is unresolved, even for a ready plan', () => {
    const g = confirmGate(preview(), { busy: false, pending });
    expect(g.enabled).toBe(false);
    expect(g.reason).toContain('has not finished');
  });
});

describe('the unresolved-confirm record', () => {
  const conf = { noActivity: ['p-trd'], acceptStatedCoverage: true };
  it('keeps exactly what the server binds a run to, and the run id of the preview', () => {
    const p = pendingFromPreview('IBKR', preview(), { from: '2025-01-01', to: '2025-12-31' }, conf, '2026-12-17T10:00:00.000Z')!;
    expect(p).toMatchObject({ runId: preview().runId, fingerprint: 'fp-1', sha256: 'a'.repeat(64), from: '2025-01-01', to: '2025-12-31',
      noActivity: ['p-trd'], acceptStatedCoverage: true, attempts: 0, lastStatus: null });
    expect(parsePendingRun(JSON.stringify(p))).toEqual(p);
  });
  it('a retry sends the identical request: same run id, report, plan and confirmations', () => {
    const p = pendingFromPreview('IBKR', preview(), { from: '2025-01-01', to: '2025-12-31' }, conf, 't')!;
    const again = parsePendingRun(JSON.stringify({ ...p, attempts: 3, lastStatus: 'unknown' }))!;
    expect(confirmBody(again)).toEqual(confirmBody(p));
    // The period is not sent: the server takes it from the stored report.
    expect(confirmBody(p)).toEqual({ sha256: 'a'.repeat(64), fingerprint: 'fp-1',
      runId: preview().runId, filename: 'report.csv', noActivity: ['p-trd'], acceptStatedCoverage: true });
  });
  it('no record without a run id and fingerprint; malformed records are ignored', () => {
    expect(pendingFromPreview('IBKR', preview({ runId: null }), { from: 'a', to: 'b' }, conf, 't')).toBeNull();
    for (const raw of [null, '', '{', '{"v":2}', JSON.stringify({ v: 1, broker: 'IBKR', runId: 'r', sha256: 'short', from: 'a', to: 'b', fingerprint: 'f', startedAt: 't', noActivity: [] })]) {
      expect(parsePendingRun(raw)).toBeNull();
    }
  });
});

describe('confirm outcomes', () => {
  const reply = (body: Record<string, unknown>, httpStatus = 200) => ({ httpStatus, body });
  it('complete and nothing new are final; coverage is described as the report header\'s period, without claiming more', () => {
    const c = describeConfirmOutcome(reply({ status: 'complete', counts: { new: 59, adopt: 0, already_imported: 104 } }));
    expect(c).toMatchObject({ tone: 'success', resolved: true, retryLabel: null });
    expect(c.lines.join(' ')).toContain('59 new transactions imported');
    expect(c.lines.join(' ')).toContain('from the period in IBKR\'s report header');
    expect(c.lines.join(' ')).toContain('does not authenticate the file and is not a financial reconciliation');
    expect(describeConfirmOutcome(reply({ status: 'nothing_new', counts: { new: 0 } })).resolved).toBe(true);
  });
  it('committed and transfers pending are not final: Finish repeats the same run', () => {
    for (const status of ['committed', 'transfers_pending']) {
      const v = describeConfirmOutcome(reply({ status, code: 'readback_failed', transfersMissing: ['t1'] }));
      expect(v).toMatchObject({ tone: 'warning', resolved: false, retryLabel: 'Finish import' });
    }
  });
  it('a lost reply, a reply without a result, in progress and unknown are never final', () => {
    expect(describeConfirmOutcome({ httpStatus: null, body: null, networkError: 'TypeError: Failed to fetch' })).toMatchObject({ resolved: false, retryLabel: 'Check result' });
    expect(describeConfirmOutcome(reply({ message: 'Server error during broker import.' }, 500))).toMatchObject({ resolved: false, retryLabel: 'Check result' });
    expect(describeConfirmOutcome(reply({ status: 'in_progress' }))).toMatchObject({ resolved: false });
    expect(describeConfirmOutcome(reply({ status: 'unknown' }, 503))).toMatchObject({ resolved: false });
    expect(describeConfirmOutcome(reply({ status: 'something_new' }))).toMatchObject({ resolved: false });
  });
  it('held is final, says the portfolios are blocked, and offers no retry', () => {
    const v = describeConfirmOutcome(reply({ status: 'held', code: 'readback_mismatch', message: 'held' }));
    expect(v).toMatchObject({ tone: 'error', resolved: true, retryLabel: null });
    expect(v.lines.join(' ')).toContain('blocked');
  });
  it('a stale plan is final and asks for a new preview', () => {
    expect(describeConfirmOutcome(reply({ status: 'failed', code: 'stale_plan' }, 409))).toMatchObject({ resolved: true, previewAgain: true });
  });
  it('a refusal is final only on the first attempt: after a lost reply it says nothing about the earlier attempt', () => {
    expect(describeConfirmOutcome(reply({ status: 'refused', code: 'report_unavailable' }, 400), 1)).toMatchObject({ resolved: true });
    expect(describeConfirmOutcome(reply({ status: 'refused', code: 'report_unavailable' }, 400), 2)).toMatchObject({ resolved: false, retryLabel: 'Check result' });
  });
  it('messages shown are masked', () => {
    const v = describeConfirmOutcome(reply({ status: 'failed', code: 'x', message: 'account U1234567' }));
    expect(v.lines.join(' ')).not.toContain('U1234567');
  });
});

describe('labels', () => {
  it('every planner outcome has a group, in a fixed order', () => {
    expect(OUTCOME_GROUPS.map((g) => g.outcome)).toEqual(['new', 'adopt', 'already_imported', 'deferred', 'review', 'acknowledged', 'rejected']);
  });
  it('reasons read as plain English, unknown codes pass through', () => {
    expect(reasonText('near_match')).toBe('close to an existing transaction, but not identical');
    expect(reasonText('brand_new_code')).toBe('brand_new_code');
    expect(reasonText(null)).toBeNull();
  });
  it('fixture sanity: the IBKR fixture account is the synthetic one', () => {
    expect(IBKR_LINES.join('\n')).toContain(ISA);
  });
});

// ------------------------------------------------------------ amendment 1: no baseline = not assessed

describe('a portfolio without a baseline is shown as not assessed, not as discrepancies', () => {
  const ISA_ID = 'p-isa', TRD_ID = 'p-trd';
  const names = new Map([[ISA_ID, 'IBKR ISA STK'], [TRD_ID, 'IBKR TRD STK']]);
  const row = (portfolio: string, outcome: string, reason: string | null) =>
    ({ label: 'l', portfolio, date: '2025-01-02', type: 'BUY', ticker: 'X', sourceKey: 'k', outcome, reason, detail: null, transactionId: null });
  const existing = (portfolio_id: string) => ({ portfolio_id, portfolio: names.get(portfolio_id)!, transactionId: 't', reason: 'holdingshub_only' as const,
    ackKey: `hh:${portfolio_id}`, detail: 'Transaction on 2025-01-02 is in HoldingsHub but not in the broker report.' });
  const counts = (o: Partial<Record<string, number>>) => ({ new: 0, adopt: 0, already_imported: 0, deferred: 0, review: 0, acknowledged: 0, rejected: 0, ...o });

  it('both baselines missing (the 2025 report on DEV): every row not assessed, no existing transaction reported missing', () => {
    const plan = {
      status: 'blocked' as const, counts: counts({ rejected: 180 }),
      rows: [...Array(135)].map(() => row('IBKR ISA STK', 'rejected', 'missing_baseline'))
        .concat([...Array(45)].map(() => row('IBKR TRD STK', 'rejected', 'missing_baseline'))),
      existingReview: [...Array(135)].map(() => existing(ISA_ID)).concat([...Array(45)].map(() => existing(TRD_ID))),
      hardStops: [{ code: 'missing_baseline', portfolio_id: ISA_ID, detail: 'd' }, { code: 'missing_baseline', portfolio_id: TRD_ID, detail: 'd' }],
      holds: [], acknowledgementsApplied: 0, acknowledgementsNotApplied: 0,
    };
    const v = planView(plan, names);
    expect(v.notAssessedPortfolios.sort()).toEqual([ISA_ID, TRD_ID]);
    expect(v.notAssessedRows).toHaveLength(180);
    expect(v.counts.rejected).toBe(0);
    expect(v.rows).toHaveLength(0);
    expect(v.existingReview).toHaveLength(0);
    expect(v.existingNotCompared).toBe(180);
    // The plan itself is untouched (its fingerprint and blocked status come from the server).
    expect(plan.counts.rejected).toBe(180);
    expect(plan.existingReview).toHaveLength(180);
  });

  it('only the portfolio without a baseline is affected; real findings elsewhere stay as they are', () => {
    const plan = {
      status: 'blocked' as const, counts: counts({ rejected: 3, new: 1 }),
      rows: [row('IBKR ISA STK', 'rejected', 'missing_baseline'), row('IBKR TRD STK', 'rejected', 'outside_period'),
        row('IBKR TRD STK', 'rejected', 'conflicting_record'), row('IBKR TRD STK', 'new', null)],
      existingReview: [existing(ISA_ID), existing(TRD_ID)],
      hardStops: [{ code: 'missing_baseline', portfolio_id: ISA_ID, detail: 'd' }],
      holds: [], acknowledgementsApplied: 0, acknowledgementsNotApplied: 0,
    };
    const v = planView(plan, names);
    expect(v.notAssessedRows).toHaveLength(1);
    expect(v.counts).toMatchObject({ rejected: 2, new: 1 });
    expect(v.rows.map((r) => r.reason)).toEqual(['outside_period', 'conflicting_record', null]);
    expect(v.existingReview.map((e) => e.portfolio_id)).toEqual([TRD_ID]);
    expect(v.existingNotCompared).toBe(1);
  });

  it('a plan with baselines is shown exactly as planned', () => {
    const plan = { status: 'held' as const, counts: counts({ review: 1 }), rows: [row('IBKR ISA STK', 'review', 'near_match')],
      existingReview: [existing(ISA_ID)], hardStops: [], holds: [], acknowledgementsApplied: 0, acknowledgementsNotApplied: 0 };
    const v = planView(plan, names);
    expect(v).toMatchObject({ notAssessedPortfolios: [], notAssessedRows: [], existingNotCompared: 0 });
    expect(v.rows).toEqual(plan.rows);
    expect(v.existingReview).toEqual(plan.existingReview);
    expect(v.counts).toEqual(plan.counts);
  });
});

// ------------------------------------------------------------ amendment 2: stale status messages

describe('invalidating the preview clears its status message', () => {
  const m = { preview: { status: 'blocked' }, status: 'Preview complete. The plan is blocked.', outcome: { title: 'Import complete' } };
  it('another file: preview, status and any earlier outcome go', () => {
    expect(invalidatePreview(m, 'new_file')).toEqual({ preview: null, status: null, outcome: null });
  });
  it('another period: preview and status go', () => {
    expect(invalidatePreview(m, 'period_changed')).toEqual({ preview: null, status: null, outcome: null });
  });
  it('the file cleared after a completed import: the result stays shown, the stale status goes', () => {
    expect(invalidatePreview(m, 'file_cleared')).toEqual({ preview: null, status: null, outcome: m.outcome });
  });
  it('the panel invalidates through this one helper on every file change, and never there touches the unresolved-confirm record', () => {
    const src = readFileSync(path.join(__dirname, '../../src/app/import/BrokerReportImport.tsx'), 'utf8');
    const fileEffect = src.slice(src.indexOf('// A different file starts again'), src.indexOf('}, [file]);'));
    expect(fileEffect).toContain("invalidate(file ? 'new_file' : 'file_cleared');");
    expect(fileEffect).not.toMatch(/PendingRun|setPending/);
    // No period is entered any more (v2: the report states it), so nothing else invalidates.
    expect(src.match(/invalidate\('period_changed'\)/g)).toBeNull();
    expect(src).not.toMatch(/type="date"/);
    const helper = src.slice(src.indexOf('const invalidate = '), src.indexOf('// A different file starts again'));
    expect(helper).toContain('setStatus(m.status)');
    expect(helper).not.toMatch(/PendingRun|setPending/);
  });
});
