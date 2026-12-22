// Plain-English wording for the automation card and the banner (broker
// ingestion step 4, Step 4). Pure; safe in client components and tested
// without a browser. Dates follow the standing UX rule (DD-MM-YYYY, UK time).

import { formatDate } from '../ui/dates';
import type { AppApprovedItem } from './adapters/ibkrReconcilingItems';

const REASONS: Record<string, string> = {
  manual: 'paused by you',
  reconciliation_mismatch: 'the reconciliation with IBKR did not balance',
  new_reconciling_item: 'a new reconciling item needs your approval',
  reports_not_aligned: 'the two IBKR reports did not cover the same date',
  reconciliation_invalid: 'the reconciliation could not be computed',
  readback_mismatch: 'saved rows did not match the import plan when read back',
  transfer_row_deleted: 'a transfer row recorded by an import has since been deleted',
  attempt_error: 'the attempt failed unexpectedly',
  retrieval_failed: 'the reports could not be retrieved from IBKR',
  data_unchanged_during_attempt: 'HoldingsHub data changed during the attempt',
  engine_self_check: 'the accounting self-check did not match',
  held: 'an import is held',
  // Step 5 (auto mode)
  recovery_failed: 'an automatic import could not be reconciled afterwards; automatic imports are stopped until it is',
  data_changed_after_import: 'HoldingsHub data changed straight after an automatic import; it will be reconciled on the next attempt',
  data_changed_during_recovery: 'HoldingsHub data changed while an automatic import was being reconciled',
  ledger_changed: 'HoldingsHub data changed between the checks and the import; nothing was imported',
  automation_state_changed: 'automation was paused or resumed during the attempt; nothing was imported',
  run_in_progress: 'an earlier automatic attempt was still in progress',
  recovery_incomplete: 'an automatic import has not finished yet',
  status_unverified: 'the database could not confirm the outcome; the next attempt checks it',
  // Step 6 (one-time hold before the first genuine automatic insertion)
  insertion_hold: 'new transactions were found and are held for your review before the first automatic import',
  insertion_hold_pending: 'new transactions are held for your review; automatic imports wait for your decision',
  hold_plan_changed: 'the held transactions changed since your review; nothing was imported',
};

/** A short phrase for a recorded reason code (unknown codes shown as they are). */
export function reasonPhrase(code: string | null | undefined): string {
  if (!code) return 'no reason recorded';
  return REASONS[code] ?? code.replace(/_/g, ' ');
}

const OUTCOMES: Record<string, { label: string; tone: 'ok' | 'attention' | 'blocked' | 'neutral' }> = {
  would_import: { label: 'Would import', tone: 'ok' },
  would_record_nothing_new: { label: 'No new transactions', tone: 'ok' },
  would_pause: { label: 'Would pause', tone: 'attention' },
  would_stop: { label: 'Stopped', tone: 'blocked' },
  retrieval_failed: { label: 'Retrieval failed', tone: 'blocked' },
  // Step 5 (auto mode)
  imported: { label: 'Imported', tone: 'ok' },
  nothing_new: { label: 'No new transactions', tone: 'ok' },
  paused: { label: 'Paused', tone: 'attention' },
  stopped: { label: 'Stopped', tone: 'blocked' },
};

/** The last attempt's outcome as a compact tag. */
export function outcomeTag(outcome: string): { label: string; tone: 'ok' | 'attention' | 'blocked' | 'neutral' } {
  return OUTCOMES[outcome] ?? { label: outcome.replace(/_/g, ' '), tone: 'neutral' };
}

const GATES: Record<string, string> = {
  scope: 'Portfolios in scope',
  reports_prepared: 'Reports read and checked',
  plan_ready: 'Import plan ready',
  no_holds_hard_stops_or_review_items: 'No holds or review items',
  engine_self_check: 'Accounting self-check',
  projected_reconciliation: 'Reconciliation with IBKR',
  data_unchanged_during_attempt: 'Data unchanged during the check',
  attempt_error: 'Check completed',
};
export function gateLabel(name: string): string { return GATES[name] ?? name.replace(/_/g, ' '); }

export type BannerException = { kind: 'paused' | 'held_run' | 'attempt_failed' | 'overdue'; tone: 'attention' | 'blocked'; count?: number; since?: string; date?: string; reasonCode?: string };

/** One line per exception for the site-wide banner. */
export function exceptionText(e: BannerException): string {
  switch (e.kind) {
    case 'held_run': return `${e.count ?? 1} import${(e.count ?? 1) === 1 ? ' is' : 's are'} held and need${(e.count ?? 1) === 1 ? 's' : ''} attention.`;
    case 'paused': return `IBKR automatic import is paused: ${reasonPhrase(e.reasonCode)}.`;
    case 'attempt_failed': return `The latest IBKR automatic attempt did not succeed: ${reasonPhrase(e.reasonCode)}.`;
    case 'overdue': return `IBKR has not been reconciled since ${formatDate(e.date)} (3 or more business days).`;
  }
}

/** A description of an item needing approval, without account numbers. */
export function approvalItemText(item: AppApprovedItem): string {
  if (item.kind === 'late_fx_posting') {
    return `${item.portfolio}: late-posted FX gain/loss of ${item.amount} GBP on ${formatDate(item.date)}`;
  }
  const prev = item.previous == null ? 'none approved before' : `previously ${item.previous}`;
  return `${item.portfolio}: IBKR FX balance for ${item.currency} differs from cash by ${item.discrepancy} (${prev})`;
}
