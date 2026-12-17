// Batch 2d: the import page with the broker report panel. Rendered to static
// HTML (react-dom/server; no browser), as the other component tests.

import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ImportPage from '../../src/app/import/page';
import NewTickersPanel from '../../src/app/import/NewTickersPanel';
import { BrokerPreviewDetails } from '../../src/app/import/BrokerReportImport';
import type { IbkrPreview } from '../../src/lib/ingest/ibkrImport';

const noop = () => {};
const ISA = '00000000-0000-0000-0000-0000000000a1';
const TRD = '00000000-0000-0000-0000-0000000000b2';

const base: IbkrPreview = {
  status: 'ready', mode: 'preview', runId: 'r', fingerprint: 'f', report: { sha256: 'a'.repeat(64), filename: 'IBKR 2025.csv' },
  accounts: [{ portfolioId: ISA, portfolio: 'IBKR ISA STK' }, { portfolioId: TRD, portfolio: 'IBKR TRD STK' }],
  statedPeriod: { from: '2025-01-01', to: '2025-12-31' },
  coverage: {
    requested: { from: '2025-01-01', to: '2025-12-31' }, source: 'user_stated', verified: false, acceptedThrough: '2025-12-31',
    checks: [], reliesOnStatedCoverage: false,
    observedActivity: [
      { portfolioId: ISA, portfolio: 'IBKR ISA STK', rows: 135, firstActivity: '2025-01-02', lastActivity: '2025-12-31', noActivity: null },
      { portfolioId: TRD, portfolio: 'IBKR TRD STK', rows: 45, firstActivity: '2025-01-03', lastActivity: '2025-12-30', noActivity: null },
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

const render = (p: IbkrPreview, opts: { noActivity?: string[]; accept?: boolean } = {}) =>
  renderToStaticMarkup(createElement(BrokerPreviewDetails, {
    preview: p, noActivity: opts.noActivity ?? [], acceptStatedCoverage: opts.accept ?? false, busy: false,
    onToggleNoActivity: noop, onToggleAcceptStated: noop,
  }));

describe('the import page', () => {
  it('opens on the HoldingsHub CSV type with the existing chooser and Preview Import; no broker panel', () => {
    const html = renderToStaticMarkup(createElement(ImportPage));
    expect(html).toContain('Import Transactions');
    expect(html).toContain('Report type');
    expect(html).toMatch(/<option value="holdingshub_csv" selected="">HoldingsHub CSV<\/option>/);
    expect(html).toContain('<option value="ibkr_flex">IBKR Flex report (original)</option>');
    expect(html).toContain('Choose File');
    expect(html).toContain('No file selected');
    expect(html).toContain('Preview Import');
    expect(html).not.toContain('Period you requested from IBKR');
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
  it('labels requested coverage as stated by the user and unverified, and never as verified coverage', () => {
    const html = render(base);
    expect(html).toContain('Requested period: 2025-01-01 to 2025-12-31');
    expect(html).toContain('(stated by you, unverified)');
    expect(html).toContain('not verified');
    expect(html).toContain('This does not establish verified coverage.');
    expect(html).toContain('for information only; not evidence that the report is complete');
    expect(html).toContain('IBKR ISA STK: 135 rows, 2025-01-02 to 2025-12-31');
  });
  it('shows every outcome count with its meaning, and the report checks', () => {
    const html = render(base);
    for (const s of ['New transactions: 2', 'Historical matches: 1', 'Already imported (duplicates): 177', 'Deferred: 0', 'Needs review: 0', 'Rejected: 0']) {
      expect(html).toContain(s);
    }
    expect(html).toContain('Report checks passed');
    expect(html).toContain('2025-03-01 — IBKR ISA STK — BUY ACME');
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
  it('offers a "no activity" confirmation for each account the server reports missing, by name', () => {
    const html = render({ status: 'stopped', mode: 'preview', runId: null, fingerprint: null, report: base.report,
      stop: { code: 'account_missing', message: 'The report has no rows for IBKR TRD STK.', accounts: [{ portfolioId: TRD, portfolio: 'IBKR TRD STK' }] } });
    expect(html).toContain('An account is missing from the report');
    expect(html).toContain('IBKR TRD STK had no activity in this period');
    expect(html).toContain('recorded as your confirmation; it is not verified');
  });
  it('a confirmed dormant account stays shown (ticked) and is described as the user\'s confirmation', () => {
    const html = render({ ...base, coverage: { ...base.coverage!, observedActivity: [
      base.coverage!.observedActivity[0],
      { portfolioId: TRD, portfolio: 'IBKR TRD STK', rows: 0, firstActivity: null, lastActivity: null, noActivity: 'user_confirmed' },
    ] } }, { noActivity: [TRD] });
    expect(html).toContain('IBKR TRD STK: no rows (you confirmed no activity)');
    expect(html).toMatch(/<input type="checkbox" checked=""\/>IBKR TRD STK had no activity/);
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
    expect(html).toContain('Not assessed (no baseline): 2');
    expect(html).toContain('not yet compared with HoldingsHub; these are not discrepancies');
    expect(html).toContain('Existing transactions not compared: 2');
    expect(html).toContain('have not been assessed');
    expect(html).toContain('Rejected: 0');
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
    expect(html).toContain('Existing transactions needing review: 1');
    expect(html).toContain('Existing transactions not compared: 1');
    expect(html).toContain('IBKR TRD STK: in HoldingsHub but not in this report. Transaction on 2025-04-04');
    expect(html).not.toContain('Transaction on 2025-03-01');
  });

  it('lists review items open, with the fields that differ', () => {
    const html = render({ ...base, status: 'held', plan: { ...base.plan!, status: 'held',
      counts: { ...base.plan!.counts, review: 1 },
      rows: [{ label: 'Trades line 9', portfolio: 'IBKR TRD STK', date: '2025-05-05', type: 'SELL', ticker: 'XYZ', sourceKey: 'k', outcome: 'review',
        reason: 'near_match', detail: null, transactionId: 't', differingFields: ['fee'] }] } });
    expect(html).toContain('<details class="mt-3 text-sm" open="">');
    expect(html).toContain('close to an existing transaction, but not identical (differs in: fee)');
  });
});
