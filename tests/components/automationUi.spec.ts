// Step 4 presentation: dates, confirm label, automation card and banner.
// Rendered to static HTML (react-dom/server; no browser), as the other component tests.

import { describe, it, expect, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

vi.mock('next/navigation', () => ({ usePathname: () => '/' }));

import { formatDate, formatDateTime, formatIbkrLocal } from '../../src/lib/ui/dates';
import { confirmLabel, stageStates } from '../../src/lib/ingest/brokerImportView';
import { exceptionText, reasonPhrase, approvalItemText } from '../../src/lib/ingest/automationView';
import { AutomationCard, CheckView } from '../../src/app/import/AutomationPanel';
import { BannerView } from '../../src/components/AutomationBanner';
import type { IbkrPreview } from '../../src/lib/ingest/ibkrImport';

const noop = () => {};

describe('dates: DD-MM-YYYY, times in UK local time', () => {
  it('formats plain dates without a time-zone shift, and instants in GMT or BST', () => {
    expect(formatDate('2026-12-18')).toBe('18-12-2026');
    expect(formatDate('2026-07-01T23:30:00Z')).toBe('02-07-2026'); // BST
    expect(formatDateTime('2026-07-01T23:30:00Z')).toBe('02-07-2026 00:30');
    expect(formatDateTime('2026-12-18T15:32:35Z')).toBe('18-12-2026 15:32'); // GMT
    expect(formatIbkrLocal('2026-12-18;10:16:06')).toBe('18-12-2026 10:16:06');
    expect(formatDate(null)).toBe('');
  });
});

describe('the confirm button never says "(0 new)"', () => {
  const p = (counts: Partial<Record<string, number>>) => ({ status: 'ready', plan: { counts: { new: 0, adopt: 0, already_imported: 0, deferred: 0, review: 0, acknowledged: 0, rejected: 0, ...counts } } }) as unknown as IbkrPreview;
  it('labels by what confirming does', () => {
    expect(confirmLabel(p({ new: 3 }))).toBe('Confirm & import (3 new)');
    expect(confirmLabel(p({ adopt: 1, already_imported: 5 }))).toBe('Confirm & link 1 match');
    expect(confirmLabel(p({ already_imported: 180 }))).toBe('Confirm report');
    expect(confirmLabel(null)).toBe('Confirm report');
  });
  it('"Not imported" only while new transactions await import; pre-import checks only for a retrieved report', () => {
    expect(stageStates(p({ already_imported: 180 }), false).imported).toBeNull();
    expect(stageStates(p({ new: 2 }), false).imported).toBe('not_run');
    expect(stageStates(p({ new: 2 }), true).imported).toBe('pass');
    expect(stageStates(p({ new: 2 }), false).projection).toBeNull();
    const retrieved = { receivedAtUtc: '2026-12-18T15:32:35Z', retrieval: 're_served', generated: 'g', period: { from: 'a', to: 'b' } };
    expect(stageStates({ ...p({}), retrieved } as IbkrPreview, false).projection).toBe('not_run');
    expect(stageStates({ ...p({}), retrieved: { ...retrieved, projection: { passed: true, reconciliationDate: '2026-12-17', atUtc: 'x' } } } as IbkrPreview, false))
      .toMatchObject({ projection: 'pass', reconciled: 'not_run' });
  });
});

describe('wording', () => {
  it('banner lines and reasons', () => {
    expect(exceptionText({ kind: 'held_run', tone: 'blocked', count: 2 })).toBe('2 imports are held and need attention.');
    expect(exceptionText({ kind: 'paused', tone: 'attention', reasonCode: 'manual' })).toBe('IBKR automatic import is paused: paused by you.');
    expect(exceptionText({ kind: 'overdue', tone: 'attention', date: '2026-12-24' })).toBe('IBKR has not been reconciled since 24-12-2026 (3 or more business days).');
    expect(reasonPhrase('something_new')).toBe('something new');
  });
  it('approval items are described exactly, without account numbers', () => {
    expect(approvalItemText({ kind: 'fx_quantity', portfolio: 'IBKR TRD STK', currency: 'USD', discrepancy: '0.000001', previous: null, reconciliationDate: '2026-03-31', fingerprint: 'f' }))
      .toBe('IBKR TRD STK: IBKR FX balance for USD differs from cash by 0.000001 (none approved before)');
    expect(approvalItemText({ kind: 'late_fx_posting', portfolio: 'IBKR ISA STK', detectedId: 'd', date: '2026-03-30', amount: '-0.42', method: 'm', references: 'r', reconciliationDate: '2026-03-31', fingerprint: 'f' }))
      .toBe('IBKR ISA STK: late-posted FX gain/loss of -0.42 GBP on 30-03-2026');
  });
});

const automation = {
  mode: 'observe' as const, portfolios: ['IBKR ISA STK', 'IBKR TRD STK'], paused: null, headId: null,
  lastReconciled: null, lastProjectionPassed: { reconciliationDate: '2026-12-17', atUtc: '2026-12-18T15:33:00Z' },
  lastAttempt: { attemptId: 'a', finishedAtUtc: '2026-12-18T15:33:00Z', outcome: 'would_record_nothing_new', reasons: [], reconciliationDate: '2026-12-17', projectionPassed: true, finalOfDay: false },
  reportsReceivedAtUtc: '2026-12-18T15:32:35Z', overdue: { overdue: false, missed: 0 },
};

describe('automation card', () => {
  it('primary information is the latest binding reconciliation; a projection is labelled as one', () => {
    const html = renderToStaticMarkup(createElement(AutomationCard, { automation, onChanged: noop }));
    expect(html).toContain('Last reconciled');
    expect(html).toContain('Automatic reconciliation pending');
    expect(html).toContain('Pre-import checks passed 17-12-2026');
    expect(html).not.toContain('Projection');
    expect(html).toContain('Observe only');
    expect(html).toContain('No new transactions');
    expect(html).toContain('Last checked 18-12-2026 15:33');
    expect(html).not.toContain('attempt');
    expect(html).not.toContain('Preview latest report'); // only with a handler
    expect(html).toContain('Pause…');
    expect(html).not.toContain('Resume…');
    expect(html).not.toContain('automation-overdue');
    expect(html).not.toContain('automation-paused');
    expect(html).toMatch(/<details data-testid="automation-details"[^>]*>/);
    expect(html).not.toMatch(/\b20\d\d-\d\d-\d\d\b/);
    const rec = renderToStaticMarkup(createElement(AutomationCard, { automation: { ...automation, lastReconciled: { reconciliationDate: '2026-12-16', atUtc: '2026-12-17T22:00:00Z' } }, onChanged: noop }));
    expect(rec).toContain('16-12-2026');
    expect(rec).not.toContain('Automatic reconciliation pending');
    const withPreview = renderToStaticMarkup(createElement(AutomationCard, { automation, onChanged: noop, onPreviewLatest: noop }));
    expect(withPreview).toMatch(/data-testid="automation-preview-latest"[^>]*>.*Preview latest report<\/button>/);
  });
  it('paused: says why and by whom, and offers Resume (which checks first)', () => {
    const html = renderToStaticMarkup(createElement(AutomationCard, { automation: { ...automation,
      paused: { id: 'p', actor: 'job', reasonCode: 'reconciliation_mismatch', note: null, at: '2026-12-18T21:05:00Z', details: {} } }, onChanged: noop }));
    expect(html).toContain('Paused: the reconciliation with IBKR did not balance');
    expect(html).toContain('Automatically · 18-12-2026 21:05');
    expect(html).toContain('data-tone="attention"');
    expect(html).toContain('text-tamber');
    expect(html).toContain('Resume…');
    expect(html).not.toContain('Pause…');
  });
  it('overdue is shown only when overdue', () => {
    const html = renderToStaticMarkup(createElement(AutomationCard, { automation: { ...automation, mode: 'auto', overdue: { overdue: true, missed: 3 } }, onChanged: noop }));
    expect(html).toContain('Not reconciled for 3 business days');
    expect(html).toContain('Weekends and UK/US market holidays are not counted.');
  });
  it('a check needing approval lists each exact item with its own tick box', () => {
    const check = { passed: false, checkedAtUtc: '2026-12-18T15:40:00Z', reconciliationDate: '2026-12-17', reconciliationStatus: 'new_item',
      reports: { v2Sha256: 'a', controlSha256: 'b', receivedAtUtc: '2026-12-18T15:32:35Z' },
      gates: [], failures: [{ name: 'projected_reconciliation', detail: 'new_item' }],
      newItems: [{ kind: 'fx_quantity' as const, portfolio: 'IBKR TRD STK', currency: 'USD', discrepancy: '0.01', previous: '0.02', reconciliationDate: '2026-12-17', fingerprint: 'f1' }],
      newRows: 0, newRowTypes: {}, dataFingerprint: 'x' };
    const html = renderToStaticMarkup(createElement(CheckView, { check, approve: new Set<string>(), onToggle: noop, disabled: false }));
    expect(html).toContain('Needs approval');
    expect(html).toContain('IBKR FX balance for USD differs from cash by 0.01 (previously 0.02)');
    expect((html.match(/type="checkbox"/g) ?? []).length).toBe(1);
    const failed = renderToStaticMarkup(createElement(CheckView, { check: { ...check, newItems: [], failures: [{ name: 'projected_reconciliation', detail: 'mismatch: cash' }] }, approve: new Set<string>(), onToggle: noop, disabled: false }));
    expect(failed).toContain('Check failed');
    expect(failed).toContain('Reconciliation with IBKR:</span> mismatch: cash');
    expect(failed).not.toContain('type="checkbox"');
  });
});

describe('banner: exception-only', () => {
  it('renders nothing without exceptions', () => {
    expect(renderToStaticMarkup(createElement(BannerView, { exceptions: [] }))).toBe('');
  });
  it('links to the import page with one line per exception', () => {
    const html = renderToStaticMarkup(createElement(BannerView, { exceptions: [{ kind: 'held_run', tone: 'blocked', count: 1 }, { kind: 'paused', tone: 'attention', reasonCode: 'manual' }] }));
    expect(html).toContain('href="/import"');
    expect(html).toContain('role="alert"');
    expect(html).toContain('1 import is held and needs attention. IBKR automatic import is paused: paused by you.');
  });
});
