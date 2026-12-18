// Batch 2d: the import page with the broker report panel. Rendered to static
// HTML (react-dom/server; no browser), as the other component tests.

import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ImportPage from '../../src/app/import/page';
import NewTickersPanel from '../../src/app/import/NewTickersPanel';
import BrokerReportImport, { BrokerPreviewDetails } from '../../src/app/import/BrokerReportImport';
import { formatById, type BrokerFormat } from '../../src/lib/ingest/brokerImportView';
import type { IbkrPreview } from '../../src/lib/ingest/ibkrImport';

const noop = () => {};
const ISA = '00000000-0000-0000-0000-0000000000a1';
const TRD = '00000000-0000-0000-0000-0000000000b2';

const base: IbkrPreview = {
  status: 'ready', mode: 'preview', runId: 'r', fingerprint: 'f', report: { sha256: 'a'.repeat(64), filename: 'IBKR 2025.csv' },
  accounts: [{ portfolioId: ISA, portfolio: 'IBKR ISA STK', account: 'U…001' }, { portfolioId: TRD, portfolio: 'IBKR TRD STK', account: 'U…002' }],
  period: { from: '2025-01-01', to: '2025-12-31' },
  coverage: {
    requested: { from: '2025-01-01', to: '2025-12-31' }, source: 'report_metadata', verified: true, acceptedThrough: '2025-12-31',
    checks: [], reliesOnStatedCoverage: false,
    evidenceScope: 'The period is IBKR\'s own statement in the report header, checked for internal consistency and completeness. It does not authenticate the uploaded file and is not a financial reconciliation.',
    report: { format: 'ibkr_flex_v2', queryName: 'HoldingsHub Export v2', generated: '2026-01-02;09:15:00', generatedTimeZone: 'America/New_York',
      generatedAtUtc: '2026-01-02T14:15:00.000Z', accounts: ['U…001', 'U…002'] },
    observedActivity: [
      { portfolioId: ISA, portfolio: 'IBKR ISA STK', account: 'U…001', rows: 135, firstActivity: '2025-01-02', lastActivity: '2025-12-31', noActivity: null },
      { portfolioId: TRD, portfolio: 'IBKR TRD STK', account: 'U…002', rows: 45, firstActivity: '2025-01-03', lastActivity: '2025-12-30', noActivity: null },
    ],
  },
  controls: { dataLines: 400, outputRows: 180, accounts: [] },
  plan: {
    status: 'ready', counts: { new: 2, adopt: 1, already_imported: 177, deferred: 0, review: 0, acknowledged: 0, rejected: 0 },
    rows: [
      { label: 'Trades line 4', portfolio: 'IBKR ISA STK', date: '2025-03-01', type: 'BUY', ticker: 'ACME', sourceKey: 'k1', outcome: 'new', reason: null, detail: null, transactionId: null },
    ],
    existingReview: [], hardStops: [], holds: [], acknowledgementsApplied: 0, acknowledgementsNotApplied: 0,
  },
};

const render = (p: IbkrPreview, opts: { accept?: boolean } = {}) =>
  renderToStaticMarkup(createElement(BrokerPreviewDetails, {
    preview: p, acceptStatedCoverage: opts.accept ?? false, busy: false, onToggleAcceptStated: noop,
  }));

describe('the import page', () => {
  it('opens on the HoldingsHub CSV type with the existing chooser and Preview Import; no broker panel', () => {
    const html = renderToStaticMarkup(createElement(ImportPage));
    expect(html).toContain('Import Transactions');
    expect(html).toContain('Report type');
    expect(html).toMatch(/<option value="holdingshub_csv" selected="">HoldingsHub CSV<\/option>/);
    expect(html).toContain('<option value="ibkr_flex">IBKR Flex report (HoldingsHub Export v2)</option>');
    expect(html).toContain('Choose File');
    expect(html).toContain('No file selected');
    expect(html).toContain('Preview Import');
    expect(html).not.toContain('Period you requested from IBKR');
    expect(html).not.toContain('type="date"');
  });
});

describe('the New Tickers block (moved unchanged)', () => {
  it('renders the tick box and, for a ticker without a currency, the currency choice', () => {
    const html = renderToStaticMarkup(createElement(NewTickersPanel, {
      newTickers: [{ ticker: 'ACME', name: 'Acme Corp' }, { ticker: 'NEWCO', needsManualCurrency: true }],
      confirmedTickers: {}, setConfirmedTickers: noop, manualMeta: {}, setManualMeta: noop,
    }));
    expect(html).toContain('New Tickers: (please tick to confirm addition)');
    expect(html).toContain('ACME');
    expect(html).toContain('(Acme Corp)');
    expect(html).toContain('NEWCO is genuinely new, but automatic lookup couldn&#x27;t determine its currency.');
    expect(html).toContain('<option value="GBP">GBP</option>');
  });
});

describe('the IBKR preview', () => {
  it('shows the period from the IBKR report header, its generation time, the accounts (shortened) and what it does not establish', () => {
    const html = render(base);
    // Step 4 layout: the reporting date in the summary; the range and the rest in collapsed details; DD-MM-YYYY.
    expect(html).toContain('Reporting date 31-12-2025');
    expect(html).toMatch(/<details data-testid="broker-coverage"[^>]*>/);
    expect(html).not.toMatch(/<details data-testid="broker-coverage"[^>]*open/);
    expect(html).toContain('01-01-2025 to 31-12-2025');
    expect(html).toContain('(IBKR&#x27;s own header, verified)');
    expect(html).toContain('02-01-2026 09:15:00');
    expect(html).toContain('(US Eastern time)');
    expect(html).toContain('IBKR ISA STK (U…001), IBKR TRD STK (U…002)');
    expect(html).toContain('It does not authenticate the uploaded file and is not a financial reconciliation.');
    expect(html).not.toContain('stated by you');
    expect(html).toContain('for information only; not evidence that the report is complete');
    expect(html).toContain('IBKR ISA STK: 135 rows, 02-01-2025 to 31-12-2025');
    expect(html).not.toMatch(/\b20\d\d-\d\d-\d\d\b/); // no ISO dates shown
  });
  it('shows every outcome count with its meaning, and the report checks', () => {
    const html = render(base);
    // Compact chips for the non-zero outcomes only.
    for (const [n, label] of [['2', 'new'], ['1', 'to link'], ['177', 'already imported']]) {
      expect(html).toMatch(new RegExp(`<span class="font-bold tabular-nums">${n}</span><span>${label}</span>`));
    }
    expect(html).not.toContain('<span>deferred</span>');
    expect(html).not.toContain('<span>need review</span>');
    // The stages, never conflated: an upload is validated, not reconciled and (with new rows) not imported; pre-import checks don't apply.
    expect(html).toContain('>Validated</span>');
    expect(html).not.toContain('Pre-import checks');
    expect(html).toContain('>Not reconciled</span>');
    expect(html).toContain('>Not imported</span>');
    expect(html).not.toContain('No new transactions');
    // Rows and report checks are in collapsed details, with each group's meaning.
    expect(html).toContain('Report checks');
    expect(html).toContain('Every report line accounted for (400 lines, 180 rows)');
    expect(html).toContain('New transactions (1)');
    expect(html).toContain('01-03-2025</span> · BUY ACME');
  });
  it('shows friendly portfolio names, never a full account number, even inside a server message', () => {
    const html = render({ ...base, status: 'held', plan: { ...base.plan!, status: 'held',
      holds: [{ code: 'coverage_unverified', portfolio_id: ISA, detail: 'Account U1234567 is verified only through 2024-12-31.' }] } });
    expect(html).toContain('Relies on earlier stated periods</span> (IBKR ISA STK)');
    expect(html).not.toContain('U1234567');
    expect(html).toContain('U…567');
  });
  it('offers the stated-coverage reliance only when the plan is held for it', () => {
    expect(render(base)).not.toContain('I rely on my earlier stated periods');
    const held = render({ ...base, status: 'held', plan: { ...base.plan!, status: 'held',
      holds: [{ code: 'coverage_unverified', portfolio_id: ISA, detail: 'd' }] } });
    expect(held).toContain('I rely on my earlier stated periods');
    expect(held).toContain('This plan is held');
    // A real gap is never bridged by a confirmation.
    const gap = render({ ...base, status: 'held', plan: { ...base.plan!, status: 'held',
      holds: [{ code: 'coverage_gap', portfolio_id: ISA, detail: 'd' }] } });
    expect(gap).not.toContain('I rely on my earlier stated periods');
    expect(gap).toContain('Gap in coverage');
  });
  it('a linked account missing from the report is refused by name; no "no activity" confirmation is offered', () => {
    const html = render({ status: 'stopped', mode: 'preview', runId: null, fingerprint: null, report: base.report,
      stop: { code: 'account_missing', message: 'The report does not list IBKR TRD STK.', accounts: [{ portfolioId: TRD, portfolio: 'IBKR TRD STK' }] } });
    expect(html).toContain('An account is missing from the report');
    expect(html).toContain('The report does not list IBKR TRD STK.');
    expect(html).not.toContain('had no activity in this period');
    expect(html).not.toContain('type="checkbox"');
  });
  it('an account IBKR lists without activity is shown as reported by IBKR, with no tick box', () => {
    const html = render({ ...base, coverage: { ...base.coverage!, observedActivity: [
      base.coverage!.observedActivity[0],
      { portfolioId: TRD, portfolio: 'IBKR TRD STK', account: 'U…002', rows: 0, firstActivity: null, lastActivity: null, noActivity: 'broker_evidenced' },
    ] } });
    expect(html).toContain('IBKR TRD STK: no activity (reported by IBKR)');
    expect(html).not.toContain('type="checkbox"');
  });
  it('an original-format report refused by the server is titled as such, with the fallback in the message', () => {
    const html = render({ status: 'stopped', mode: 'preview', runId: null, fingerprint: null, report: base.report,
      stop: { code: 'original_format_not_accepted', message: 'This is an original-format IBKR Flex report … use the Excel workbook and import its output as a HoldingsHub CSV.' } });
    expect(html).toContain('Original-format IBKR report. Nothing from this report can be imported.');
    expect(html).toContain('Excel workbook');
  });
  it('shows the missing baseline as a block, by portfolio name', () => {
    const html = render({ ...base, status: 'blocked', plan: { ...base.plan!, status: 'blocked',
      hardStops: [{ code: 'missing_baseline', portfolio_id: TRD, detail: 'IBKR TRD STK has no ingest baseline.' }] } });
    expect(html).toContain('This plan is blocked');
    expect(html).toContain('No import baseline is set</span> (IBKR TRD STK)');
  });
  it('without baselines, rows are "not assessed" and existing transactions "not compared", never rejected or missing (amendment 1)', () => {
    const html = render({ ...base, status: 'blocked', plan: { ...base.plan!, status: 'blocked',
      counts: { new: 0, adopt: 0, already_imported: 0, deferred: 0, review: 0, acknowledged: 0, rejected: 2 },
      rows: [
        { label: 'Trades line 4', portfolio: 'IBKR ISA STK', date: '2025-03-01', type: 'BUY', ticker: 'ACME', sourceKey: 'k1', outcome: 'rejected', reason: 'missing_baseline', detail: null, transactionId: null },
        { label: 'Trades line 5', portfolio: 'IBKR TRD STK', date: '2025-03-02', type: 'SELL', ticker: 'XYZ', sourceKey: 'k2', outcome: 'rejected', reason: 'missing_baseline', detail: null, transactionId: null },
      ],
      existingReview: [
        { portfolio_id: ISA, portfolio: 'IBKR ISA STK', transactionId: 't1', reason: 'holdingshub_only', ackKey: 'a1', detail: 'Transaction on 2025-03-01 is in HoldingsHub but not in the broker report.' },
        { portfolio_id: TRD, portfolio: 'IBKR TRD STK', transactionId: 't2', reason: 'holdingshub_only', ackKey: 'a2', detail: 'Transaction on 2025-03-02 is in HoldingsHub but not in the broker report.' },
      ],
      hardStops: [{ code: 'missing_baseline', portfolio_id: ISA, detail: 'd' }, { code: 'missing_baseline', portfolio_id: TRD, detail: 'd' }] } });
    expect(html).toContain('Not assessed (no baseline) (2)');
    expect(html).toContain('not yet compared with HoldingsHub; these are not discrepancies');
    expect(html).toContain('<span class="font-bold tabular-nums">2</span><span>not assessed</span>');
    expect(html).toContain('Existing transactions not compared</span><span class="min-w-0 break-words">2 (no baseline;');
    expect(html).toContain('have not been assessed. These are not discrepancies.');
    expect(html).not.toContain('<span>rejected</span>');
    expect(html).not.toContain('Needs review:');
    expect(html).not.toContain('in HoldingsHub but not in the broker report');
    expect(html).not.toContain('Existing transactions needing review');
    expect(html).not.toContain('Rejected (2)');
    expect(html).not.toContain('the portfolio has no import baseline'); // no per-row "rejected" reason
    expect(html).toContain('This plan is blocked'); // still blocked: nothing can be confirmed
  });

  it('with one baseline missing, only the other portfolio\'s genuine review items are listed', () => {
    const html = render({ ...base, status: 'blocked', plan: { ...base.plan!, status: 'blocked',
      existingReview: [
        { portfolio_id: ISA, portfolio: 'IBKR ISA STK', transactionId: 't1', reason: 'holdingshub_only', ackKey: 'a1', detail: 'Transaction on 2025-03-01 is in HoldingsHub but not in the broker report.' },
        { portfolio_id: TRD, portfolio: 'IBKR TRD STK', transactionId: 't2', reason: 'holdingshub_only', ackKey: 'a2', detail: 'Transaction on 2025-04-04 is in HoldingsHub but not in the broker report.' },
      ],
      hardStops: [{ code: 'missing_baseline', portfolio_id: ISA, detail: 'd' }] } });
    expect(html).toContain('Needs review: 1');
    expect(html).toContain('Existing transactions not compared</span><span class="min-w-0 break-words">1 (no baseline;');
    expect(html).toContain('IBKR TRD STK: in HoldingsHub but not in this report. Transaction on 2025-04-04');
    expect(html).not.toContain('Transaction on 2025-03-01');
  });

  it('lists review items open, with the fields that differ', () => {
    const html = render({ ...base, status: 'held', plan: { ...base.plan!, status: 'held',
      counts: { ...base.plan!.counts, review: 1 },
      rows: [{ label: 'Trades line 9', portfolio: 'IBKR TRD STK', date: '2025-05-05', type: 'SELL', ticker: 'XYZ', sourceKey: 'k', outcome: 'review',
        reason: 'near_match', detail: null, transactionId: 't', differingFields: ['fee'] }] } });
    // Review items are an exception: always visible (not in a collapsed section).
    expect(html).toMatch(/<section data-testid="broker-review" data-tone="blocked"[^>]*>/);
    expect(html).toContain('Needs review: 1');
    expect(html).toContain('close to an existing transaction, but not identical (differs in: fee)');
  });

  it('with no new transactions: a "No new transactions" tag, and no "Not imported"', () => {
    const html = render({ ...base, plan: { ...base.plan!, counts: { ...base.plan!.counts, new: 0, adopt: 0, already_imported: 177 }, rows: [] } });
    expect(html).toContain('>No new transactions</span>');
    expect(html).not.toContain('Not imported');
    expect(html).toContain('<span class="font-bold tabular-nums">177</span><span>already imported</span>');
    // Technical details stay collapsed by default.
    for (const id of ['broker-controls', 'broker-coverage', 'broker-technical']) expect(html).not.toMatch(new RegExp(`<details data-testid="${id}"[^>]*open`));
  });
});

describe('Preview latest retrieved report (Step 3)', () => {
  it('moved to the automatic-import card (owner only): the IBKR upload panel and the CSV import no longer show it', () => {
    const html = renderToStaticMarkup(createElement(BrokerReportImport, { format: formatById('ibkr_flex') as BrokerFormat, file: null, firstLine: null, onImported: noop }));
    expect(html).not.toContain('broker-preview-latest');
    expect(html).not.toContain('Preview latest');
    expect(html).toMatch(/<button disabled=""[^>]*>.*Preview Import<\/button>/); // the manual preview still needs a file
    expect(renderToStaticMarkup(createElement(ImportPage))).not.toContain('Preview latest retrieved report');
  });
  it('a preview of the automated retrieval says when and how it was obtained, and that nothing is imported until confirmed', () => {
    const html = renderToStaticMarkup(createElement(BrokerPreviewDetails, {
      preview: { ...base, report: { sha256: 'd'.repeat(64), filename: 'IBKR automated retrieval 2026-12-18T15:32:35Z' },
        retrieved: { receivedAtUtc: '2026-12-18T15:32:35Z', retrieval: 're_served', generated: '2026-12-18;10:16:06', period: { from: '2025-12-18', to: '2026-12-17' } } },
      acceptStatedCoverage: false, busy: false, onToggleAcceptStated: noop }));
    expect(html).toContain('data-testid="broker-retrieved"');
    expect(html).toContain('Retrieved automatically 18-12-2026 15:32');
    expect(html).toContain('18-12-2026 10:16:06 US Eastern time');
    expect(html).toContain('re-served a report it had already generated');
    expect(html).toContain('>Not imported</span>'); // 2 new rows await a confirm
    expect(html).toContain('>Pre-import checks not run</span>'); // none recorded for this exact report
  });
  it('the automation\'s projection of exactly this report is a projection, never "Reconciled"', () => {
    const retrieved = { receivedAtUtc: '2026-12-18T15:32:35Z', retrieval: 're_served' as const, generated: '2026-12-18;10:16:06', period: { from: '2025-12-18', to: '2026-12-17' } };
    const passed = renderToStaticMarkup(createElement(BrokerPreviewDetails, { preview: { ...base, retrieved: { ...retrieved, projection: { passed: true, reconciliationDate: '2026-12-17', atUtc: '2026-12-18T15:33:00Z' } } },
      acceptStatedCoverage: false, busy: false, onToggleAcceptStated: noop }));
    expect(passed).toContain('>Pre-import checks passed</span>');
    expect(passed).toContain('>Not reconciled</span>');
    expect(passed).not.toContain('>Reconciled</span>');
    const failed = renderToStaticMarkup(createElement(BrokerPreviewDetails, { preview: { ...base, retrieved: { ...retrieved, projection: { passed: false, reconciliationDate: '2026-12-17', atUtc: '2026-12-18T15:33:00Z' } } },
      acceptStatedCoverage: false, busy: false, onToggleAcceptStated: noop }));
    expect(failed).toContain('>Pre-import checks failed</span>');
  });
  it('an uploaded report\'s preview has no retrieval notice', () => {
    const html = renderToStaticMarkup(createElement(BrokerPreviewDetails, { preview: base, acceptStatedCoverage: false, busy: false, onToggleAcceptStated: noop }));
    expect(html).not.toContain('broker-retrieved');
  });
});
