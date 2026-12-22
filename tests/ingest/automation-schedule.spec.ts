// Step 6 scheduled automation: the pure rules (final attempt, once-per-day
// notifications, token expiry, weekly health) and the holiday behaviour of the
// whole chain (expected reporting date, skip rule, overdue). No I/O.
// docs/BROKER-INGESTION-DESIGN.md §17.

import { describe, it, expect } from 'vitest';
import { isFinalAttempt, ukTime, ukWeekday, notifyDecision, recordNotified, tokenStatus, weeklyHealth, holdBlocksAttempt, releaseMatchesHold, type HealthInputs } from '@/lib/ingest/automationSchedule';
import { expectedReportingDate, skipDecision, type BindingRecord } from '@/lib/ingest/automationRuns';
import { reconciliationOverdue } from '@/lib/ingest/automationCalendar';

describe('the day\'s final attempt (UK time, summer time included)', () => {
  it('is any attempt from 19:30 UK: the 20:00 attempt, not 13:00 or 16:00 or a catch-up after midnight', () => {
    expect(isFinalAttempt(new Date('2026-12-22T13:00:00Z'))).toBe(false);
    expect(isFinalAttempt(new Date('2026-12-22T16:00:00Z'))).toBe(false);
    expect(isFinalAttempt(new Date('2026-12-22T20:00:00Z'))).toBe(true);
    expect(isFinalAttempt(new Date('2026-12-23T00:30:00Z'))).toBe(false);
  });
  it('follows the clocks: 19:30 UK is 19:30 UTC in winter and 18:30 UTC in summer', () => {
    expect([ukTime(new Date('2027-03-27T19:29:00Z')), isFinalAttempt(new Date('2027-03-27T19:29:00Z'))]).toEqual(['19:29', false]);
    expect(isFinalAttempt(new Date('2027-03-27T19:30:00Z'))).toBe(true);
    expect([ukTime(new Date('2027-03-29T18:29:00Z')), isFinalAttempt(new Date('2027-03-29T18:29:00Z'))]).toEqual(['19:29', false]); // BST
    expect(isFinalAttempt(new Date('2027-03-29T18:30:00Z'))).toBe(true);
    expect(ukTime(new Date('2027-10-31T19:30:00Z'))).toBe('19:30'); // back to GMT
  });
  it('knows the UK weekday (Monday heartbeat), also near midnight UTC in summer', () => {
    expect(ukWeekday(new Date('2027-03-29T12:00:00Z'))).toBe(1);
    expect(ukWeekday(new Date('2027-07-04T23:30:00Z'))).toBe(1); // 00:30 BST on Monday
    expect(ukWeekday(new Date('2026-12-27T12:00:00Z'))).toBe(7);
  });
});

describe('notifications: at most once per event per UK day', () => {
  const o = { day: '2026-12-22', finalAttempt: false, dailySuccess: false };
  it('sends a condition that needs the owner at once, then not again that day; again the next day', () => {
    expect(notifyDecision({}, 'held_run', 'prompt', o).send).toBe(true);
    const log = recordNotified({}, '2026-12-22', 'held_run');
    expect(notifyDecision(log, 'held_run', 'prompt', o)).toEqual({ send: false, reason: 'held_run already sent today' });
    expect(notifyDecision(log, 'held_run', 'prompt', { ...o, finalAttempt: true }).send).toBe(false);
    expect(notifyDecision(log, 'reconciliation_mismatch', 'prompt', o).send).toBe(true); // a different event
    expect(notifyDecision(log, 'held_run', 'prompt', { ...o, day: '2026-12-23' }).send).toBe(true);
  });
  it('sends a retryable condition only on the final attempt, once', () => {
    expect(notifyDecision({}, 'attempt_failed', 'final', o).send).toBe(false);
    expect(notifyDecision({}, 'attempt_failed', 'final', { ...o, finalAttempt: true }).send).toBe(true);
    const log = recordNotified({}, '2026-12-22', 'attempt_failed');
    expect(notifyDecision(log, 'attempt_failed', 'final', { ...o, finalAttempt: true }).send).toBe(false);
  });
  it('sends the daily success message only while switched on, once a day, on any attempt', () => {
    expect(notifyDecision({}, 'daily_success', 'final', o).reason).toBe('daily success messages are off');
    expect(notifyDecision({}, 'daily_success', 'final', { ...o, dailySuccess: true }).send).toBe(true);
    expect(notifyDecision(recordNotified({}, '2026-12-22', 'daily_success'), 'daily_success', 'final', { ...o, dailySuccess: true }).send).toBe(false);
  });
  it('keeps a week of history and records each event once', () => {
    let log = recordNotified({ '2026-12-10': ['x'], '2026-12-15': ['y'] }, '2026-12-22', 'a');
    log = recordNotified(log, '2026-12-22', 'a');
    expect(log).toEqual({ '2026-12-15': ['y'], '2026-12-22': ['a'] });
  });
});

describe('Flex token expiry warnings (30 days once, then daily from 7 days)', () => {
  const T = '2027-01-10';
  it('is unknown without a valid recorded date', () => {
    for (const v of [null, undefined, '', '2027-13-01', 'soon']) expect(tokenStatus(v, T)).toMatchObject({ status: 'unknown', warn: false });
  });
  it('warns once in the 30-day band (even if the 30th day itself was missed), daily from 7 days and after expiry', () => {
    expect(tokenStatus('2027-02-10', T)).toMatchObject({ status: 'ok', days: 31, warn: false });
    expect(tokenStatus('2027-02-09', T)).toMatchObject({ status: 'expiring', days: 30, warn: true, band: '30' });
    expect(tokenStatus('2027-02-05', T)).toMatchObject({ days: 26, warn: true, band: '30' });
    expect(tokenStatus('2027-02-05', T, '2027-02-05')).toMatchObject({ days: 26, warn: false }); // already warned for this expiry
    expect(tokenStatus('2027-02-05', T, '2026-02-05')).toMatchObject({ warn: true }); // warned for an older token
    expect(tokenStatus('2027-01-18', T, '2027-01-18')).toMatchObject({ days: 8, warn: false });
    expect(tokenStatus('2027-01-17', T, '2027-01-17')).toMatchObject({ days: 7, warn: true, band: 'daily' });
    expect(tokenStatus('2027-01-10', T, '2027-01-10')).toMatchObject({ days: 0, warn: true });
    expect(tokenStatus('2027-01-09', T)).toMatchObject({ status: 'expired', days: -1, warn: true });
  });
});

describe('weekly heartbeat', () => {
  const healthy: HealthInputs = { lastReconciled: '2026-12-21', overdue: false, paused: false, heldRuns: 0, unboundRuns: 0, holdPending: false,
    token: tokenStatus('2027-06-01', '2026-12-22'), recentCrash: false, autoMode: true };
  it('is healthy only when nothing needs the owner', () => {
    expect(weeklyHealth(healthy)).toEqual({ healthy: true, reasons: [] });
  });
  it('needs attention for each open item', () => {
    const cases: [Partial<HealthInputs>, RegExp][] = [
      [{ autoMode: false }, /not in auto mode/], [{ lastReconciled: null }, /no successful/], [{ overdue: true }, /overdue/], [{ paused: true }, /paused/],
      [{ heldRuns: 1 }, /held/], [{ unboundRuns: 1 }, /awaiting reconciliation/], [{ holdPending: true }, /await your review/],
      [{ token: tokenStatus(null, '2026-12-22') }, /expiry date not recorded/], [{ token: tokenStatus('2027-01-10', '2026-12-22') }, /expires in 19/],
      [{ token: tokenStatus('2026-12-01', '2026-12-22') }, /token expired/], [{ recentCrash: true }, /crashed/],
    ];
    for (const [over, re] of cases) {
      const v = weeklyHealth({ ...healthy, ...over });
      expect(v.healthy, JSON.stringify(over)).toBe(false);
      expect(v.reasons.join('; ')).toMatch(re);
    }
  });
});

describe('holiday behaviour of the scheduled chain', () => {
  const ok = (reconciliationDate: string, controlGeneratedDate: string) => ({ status: 'ok', reconciliationDate, controlGeneratedDate, ledgerFingerprint: 'f'.repeat(64) } as BindingRecord);
  it('expects the last business day before today, skipping weekends and UK and US market holidays', () => {
    expect(expectedReportingDate('2026-12-29')).toBe('2026-12-24'); // Christmas Day and the Boxing Day substitute (28th)
    expect(expectedReportingDate('2027-01-04')).toBe('2026-12-31'); // New Year's Day and the weekend
    expect(expectedReportingDate('2027-03-30')).toBe('2027-03-25'); // Good Friday and Easter Monday
    expect(expectedReportingDate('2027-01-19')).toBe('2027-01-15'); // US: Martin Luther King Day
    expect(expectedReportingDate('2027-11-26')).toBe('2027-11-24'); // US: Thanksgiving
  });
  it('skips on a holiday after the last business day was reconciled the same day; never on stale data', () => {
    expect(skipDecision(ok('2026-12-24', '2026-12-28'), '2026-12-28', 'f'.repeat(64)).skip).toBe(true); // UK bank holiday
    expect(skipDecision(ok('2026-12-24', '2026-12-25'), '2026-12-28', 'f'.repeat(64)).skip).toBe(false); // control report not from today
  });
  it('accepts IBKR\'s reporting date on a UK-only holiday (US markets open) as complete', () => {
    expect(skipDecision(ok('2027-03-29', '2027-03-30'), '2027-03-30', 'f'.repeat(64))).toMatchObject({ skip: true, expectedDate: '2027-03-25' });
  });
  it('counts overdue in business days, so the Christmas holidays alone never raise the alert', () => {
    expect(reconciliationOverdue('2026-12-23', new Date('2026-12-30T21:00:00Z'))).toEqual({ overdue: false, missed: 2 }); // 24th, 29th
    expect(reconciliationOverdue('2026-12-23', new Date('2026-12-31T21:00:00Z'))).toEqual({ overdue: true, missed: 3 });
    expect(reconciliationOverdue('2026-12-24', new Date('2026-12-30T21:00:00Z')).overdue).toBe(false);
  });
});

describe('one-time hold bookkeeping', () => {
  it('a pending hold stops every attempt except an approved release; recovery outcomes are kept', () => {
    expect(holdBlocksAttempt(true, false, 'proceed')).toBe(true);
    expect(holdBlocksAttempt(true, false, 'skipped')).toBe(true);
    expect(holdBlocksAttempt(true, false, 'stopped')).toBe(false); // e.g. recovery failed: that outcome is reported instead
    expect(holdBlocksAttempt(true, false, 'paused')).toBe(false);
    expect(holdBlocksAttempt(true, true, 'proceed')).toBe(false);
    expect(holdBlocksAttempt(false, false, 'proceed')).toBe(false);
  });
  it('a release must name exactly the held report and plan', () => {
    const h = { v2Sha256: 'a'.repeat(64), planFingerprint: 'b'.repeat(64) };
    expect(releaseMatchesHold(h, 'a'.repeat(64), 'b'.repeat(64)).ok).toBe(true);
    expect(releaseMatchesHold(h, 'c'.repeat(64), 'b'.repeat(64)).reason).toMatch(/not the held report/);
    expect(releaseMatchesHold(h, 'a'.repeat(64), 'c'.repeat(64)).reason).toMatch(/not the held plan/);
    expect(releaseMatchesHold(null, 'a'.repeat(64), 'b'.repeat(64)).reason).toMatch(/no hold is pending/);
  });
});
