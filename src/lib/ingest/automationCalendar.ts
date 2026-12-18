// The overdue-reconciliation rule (broker ingestion step 4, Step 4;
// docs/BROKER-INGESTION-DESIGN.md §17, decision 2026-12-18).
//
// A reconciliation is overdue when THREE OR MORE business days have passed
// since the last successful (binding) reconciliation date without a newer one.
// Business days follow the rule the import planner already uses
// (plan.ts nextBusinessDay): not a weekend and not a UK or US market holiday
// (src/lib/marketHolidays.ts). Weekends and holidays therefore never count.
//
// The newest date a reconciliation can be for is the last business day
// before today (IBKR reconciles the last business day). "Today" is the UK
// date. Pure functions.

import { nextBusinessDay } from '@/lib/ingest/plan';

export const OVERDUE_BUSINESS_DAYS = 3;

/** The calendar date in the UK (Europe/London) at this instant, as YYYY-MM-DD. */
export function ukDate(now: Date): string {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/**
 * Business days d with lastReconciled < d < today: the reconciliation dates
 * that could have been reconciled by now and were not.
 */
export function businessDaysMissed(lastReconciled: string, todayUk: string): number {
  let n = 0;
  for (let d = nextBusinessDay(lastReconciled); d < todayUk; d = nextBusinessDay(d)) {
    n++;
    if (n > 3660) break; // a decade: far beyond any meaningful answer
  }
  return n;
}

/** Whether the last binding reconciliation is overdue at this instant. Null last date: nothing to be overdue against. */
export function reconciliationOverdue(lastReconciled: string | null, now: Date, threshold = OVERDUE_BUSINESS_DAYS): { overdue: boolean; missed: number } {
  if (!lastReconciled || !/^\d{4}-\d{2}-\d{2}$/.test(lastReconciled)) return { overdue: false, missed: 0 };
  const missed = businessDaysMissed(lastReconciled, ukDate(now));
  return { overdue: missed >= threshold, missed };
}
