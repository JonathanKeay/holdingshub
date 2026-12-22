// Scheduled automation: the pure rules of Step 6 (broker ingestion step 4;
// docs/BROKER-INGESTION-DESIGN.md §17). Broker-neutral, no I/O, so every rule
// is unit-tested: the day's final attempt, once-per-day notifications, Flex
// token expiry warnings and the weekly health verdict. The overdue rule and
// the business-day calendar are reused from automationCalendar.ts.

import { ukDate } from '@/lib/ingest/automationCalendar';

export { ukDate };

/** UK local time "HH:MM" at `now`. */
export function ukTime(now: Date): string {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const g = (t: string) => p.find((x) => x.type === t)?.value ?? '00';
  return `${g('hour')}:${g('minute')}`;
}

/** UK weekday at `now`: 1 = Monday ... 7 = Sunday. */
export function ukWeekday(now: Date): number {
  const d = new Date(`${ukDate(now)}T12:00:00Z`).getUTCDay();
  return d === 0 ? 7 : d;
}

/**
 * Scheduled attempts at 13:00, 16:00 and 20:00 UK: an attempt that starts at
 * or after 19:30 UK is the day's final attempt (retryable failures are
 * reported only then). A catch-up run after midnight is not final: that day's
 * attempts follow. Pure.
 */
export const FINAL_ATTEMPT_FROM = '19:30';
export function isFinalAttempt(now: Date, from = FINAL_ATTEMPT_FROM): boolean {
  return ukTime(now) >= from;
}

// ---------------------------------------------------------------- notifications

/** Sent notifications by UK day: { "2026-12-22": ["daily_success", ...] }. */
export type NotifiedLog = Record<string, string[]>;

export type NotifyDecision = { send: boolean; reason: string };

/**
 * Whether to send `event` now: at most once per event per UK day; a retryable
 * ('final') condition only on the day's final attempt; the daily success
 * message only while daily success messages are switched on. Pure.
 */
export function notifyDecision(log: NotifiedLog, event: string, timing: 'prompt' | 'final', o: { day: string; finalAttempt: boolean; dailySuccess: boolean }): NotifyDecision {
  if (event === 'daily_success') {
    if (!o.dailySuccess) return { send: false, reason: 'daily success messages are off' };
  } else if (timing === 'final' && !o.finalAttempt) {
    return { send: false, reason: `${event}: retryable, only after the final attempt` };
  }
  if ((log[o.day] ?? []).includes(event)) return { send: false, reason: `${event} already sent today` };
  return { send: true, reason: 'send' };
}

/** The log with `event` recorded for `day`; days older than a week are dropped. Pure. */
export function recordNotified(log: NotifiedLog, day: string, event: string): NotifiedLog {
  const cutoff = new Date(`${day}T00:00:00Z`);
  cutoff.setUTCDate(cutoff.getUTCDate() - 7);
  const keep = cutoff.toISOString().slice(0, 10);
  const out: NotifiedLog = Object.fromEntries(Object.entries(log).filter(([d]) => d >= keep));
  out[day] = [...new Set([...(out[day] ?? []), event])];
  return out;
}

// ---------------------------------------------------------------- Flex token expiry

export type TokenStatus =
  | { status: 'unknown'; days: null; warn: false; band: null }
  | { status: 'ok'; days: number; warn: false; band: null }
  | { status: 'expiring'; days: number; warn: boolean; band: '30' | 'daily' }
  | { status: 'expired'; days: number; warn: true; band: 'daily' };

/**
 * Flex token expiry (§17: warnings at 30 and 7 days, then daily). `expires`
 * is the date the owner recorded ("YYYY-MM-DD"; blank = unknown). The 30-day
 * warning is sent once (`warned30For` = the expiry date it was sent for), even
 * if the health check did not run on exactly the 30th day; from 7 days, and
 * after expiry, every day. Pure.
 */
export function tokenStatus(expires: string | null | undefined, today: string, warned30For: string | null = null): TokenStatus {
  if (!expires || !/^\d{4}-\d{2}-\d{2}$/.test(expires) || Number.isNaN(Date.parse(`${expires}T00:00:00Z`))) return { status: 'unknown', days: null, warn: false, band: null };
  const days = Math.round((Date.parse(`${expires}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
  if (days < 0) return { status: 'expired', days, warn: true, band: 'daily' };
  if (days <= 7) return { status: 'expiring', days, warn: true, band: 'daily' };
  if (days <= 30) return { status: 'expiring', days, warn: warned30For !== expires, band: '30' };
  return { status: 'ok', days, warn: false, band: null };
}

// ---------------------------------------------------------------- weekly health

export type HealthInputs = {
  /** The newest OK binding reconciliation date, or null. */
  lastReconciled: string | null;
  overdue: boolean;
  paused: boolean;
  heldRuns: number;
  /** Automated runs committed without a binding reconciliation (awaiting recovery). */
  unboundRuns: number;
  /** A one-time hold awaiting the owner's review. */
  holdPending: boolean;
  token: TokenStatus;
  /** A job crash in the last seven days. */
  recentCrash: boolean;
  /** The automation status record shows auto mode. */
  autoMode: boolean;
};

/** The weekly heartbeat: healthy only when nothing needs the owner. Reasons are plain-English, for the job log only (the message itself has none). Pure. */
export function weeklyHealth(h: HealthInputs): { healthy: boolean; reasons: string[] } {
  const r: string[] = [];
  if (!h.autoMode) r.push('automation is not in auto mode');
  if (!h.lastReconciled) r.push('no successful automatic reconciliation yet');
  if (h.overdue) r.push('reconciliation overdue');
  if (h.paused) r.push('automation paused');
  if (h.heldRuns > 0) r.push(`${h.heldRuns} held import(s)`);
  if (h.unboundRuns > 0) r.push(`${h.unboundRuns} automatic import(s) awaiting reconciliation`);
  if (h.holdPending) r.push('new transactions await your review');
  if (h.token.status === 'unknown') r.push('token expiry date not recorded');
  if (h.token.status === 'expiring' && h.token.days <= 30) r.push(`token expires in ${h.token.days} day(s)`);
  if (h.token.status === 'expired') r.push('token expired');
  if (h.recentCrash) r.push('the job crashed in the last seven days');
  return { healthy: r.length === 0, reasons: r };
}

// ---------------------------------------------------------------- one-time hold (job bookkeeping)

/** A pending hold blocks every attempt except an approved release (after recovery: a recovery stop or pause keeps its own outcome). Pure. */
export function holdBlocksAttempt(holdPending: boolean, releasing: boolean, preflightOutcome: string): boolean {
  return holdPending && !releasing && (preflightOutcome === 'proceed' || preflightOutcome === 'skipped');
}

/** A release must name exactly the held v2 report and its plan fingerprint (as shown in the import page preview). Pure. */
export function releaseMatchesHold(hold: { v2Sha256: string; planFingerprint: string } | null | undefined, v2Sha256: string, planFingerprint: string): { ok: boolean; reason: string } {
  if (!hold) return { ok: false, reason: 'no hold is pending, so there is nothing to release' };
  if (hold.v2Sha256 !== v2Sha256) return { ok: false, reason: 'the report SHA-256 is not the held report' };
  if (hold.planFingerprint !== planFingerprint) return { ok: false, reason: 'the plan fingerprint is not the held plan' };
  return { ok: true, reason: 'matches the pending hold' };
}
