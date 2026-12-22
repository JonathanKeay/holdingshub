// IBKR automation AUTO mode — broker ingestion step 4, Step 5. Synthetic
// owner and reports, in-memory fake database (which simulates the commit
// guard of migration 20261222090000; the real one is checked in tests/db),
// temporary report store; no real database, report or network.
// docs/BROKER-INGESTION-DESIGN.md §17.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FakeDb } from './fakeSupabase';
import { ISA_NO, TRD_NO } from './ibkrFixtures';
import { controlBytes, v2Report, CONTROL_ACCOUNTS, NO_ITEMS, D, NOW, PISA, PTRD, ACME, POLB, ANCHOR_DATE } from './ibkrControlFixtures';

vi.mock('yahoo-finance2', () => ({ default: { quoteSummary: async () => { throw new Error('offline in tests'); } } }));
vi.mock('@/lib/logo', () => ({ fetchCompanyWeburlFromFinnhub: async () => null }));
vi.mock('@/lib/newAssetDomainEnrichment', () => ({ enrichNewAssetDomain: async () => undefined }));

import { ibkrAutoPreflight, ibkrAutoAttempt } from '@/lib/ingest/ibkrAuto';
import { expectedReportingDate, skipDecision, notificationFor, readBinding, readLedger, recordBinding, type BindingRecord } from '@/lib/ingest/automationRuns';
import { recordPause, recordResume, readPauseState } from '@/lib/ingest/automationDecisions';
import { confirmIngest } from '@/lib/ingest/commit';
import { lastBindingReconciliation } from '@/lib/ingest/ibkrAutomationControl';
import { storeReport } from '@/lib/ingest/reportStore';
import type { ObserveReportInput } from '@/lib/ingest/ibkrObserve';
import { previewIbkrImport, planIbkrReportReadOnly } from '@/lib/ingest/ibkrImport';

const U = '00000000-0000-0000-0000-0000000000a1';
const CASH = '00000000-0000-0000-0000-0000000000c1';
let db: FakeDb;
let base: string;
let root: string;

function seed(trdDeposit = 167.44) {
  db = new FakeDb();
  db.nowMs = NOW.getTime();
  db.t.portfolios.push(
    { id: PISA, user_id: U, name: 'IBKR ISA STK (synthetic)', import_name: 'IBKR ISA STK', base_currency: 'GBP', ingest_baseline: '2026-02-28', broker_account_ref: `IBKR:${ISA_NO}` },
    { id: PTRD, user_id: U, name: 'IBKR TRD STK (synthetic)', import_name: 'IBKR TRD STK', base_currency: 'GBP', ingest_baseline: '2026-02-28', broker_account_ref: `IBKR:${TRD_NO}` });
  db.t.assets.push(
    { id: CASH, ticker: 'CASH.GBP', name: 'Cash', currency: 'GBP', status: 'active', resolved_ticker: null, logo_url: null },
    { id: ACME, ticker: 'ACME', name: 'Acme', currency: 'USD', status: 'active', resolved_ticker: null, logo_url: null },
    { id: POLB, ticker: 'POLB.L', name: 'Poolbeg', currency: 'GBP', status: 'active', resolved_ticker: null, logo_url: null });
  const tx = (portfolio_id: string, asset_id: string, type: string, date: string, quantity: number, cash_value: number) => ({
    id: randomUUID(), user_id: U, portfolio_id, asset_id, type, date: `${date}T00:00:00+00:00`, created_at: `${date}T09:00:00+00:00`,
    quantity, price: type === 'DEP' ? 1 : 0, fee: 0, cash_value, cash_ccy: 'GBP', settle_value: null, settle_ccy: null, cash_fx_to_portfolio: null,
    split_factor: null, notes: null, source_key: null });
  db.t.transactions.push(
    tx(PTRD, CASH, 'DEP', '2026-02-01', trdDeposit, trdDeposit),
    tx(PISA, CASH, 'DEP', '2026-02-01', 500, 500),
    tx(PISA, POLB, 'BUY', '2026-01-15', 1000, 0));
}

const SCOPE = { ownerUserId: U, portfolios: [{ id: PISA, importName: 'IBKR ISA STK' }, { id: PTRD, importName: 'IBKR TRD STK' }] };
const START = {
  date: ANCHOR_DATE, source: 'synthetic start',
  balances: { 'IBKR ISA STK': { GBP: '500' }, 'IBKR TRD STK': { GBP: '10', USD: '200' } },
  acceptedResiduals: { reconciliationDate: '2026-03-30', residuals: { 'IBKR ISA STK': { GBP: '0' }, 'IBKR TRD STK': { GBP: '0.000001' } } },
};
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const V2 = () => new Uint8Array(v2Report());
const CTL = () => new Uint8Array(controlBytes(CONTROL_ACCOUNTS(), { date: D }));
/** As the job passes them: fetched by this attempt, generated during the request, not stored before. */
const fetched = (bytes: Uint8Array): ObserveReportInput => ({
  bytes, sha256: sha(bytes), source: 'fetched', requestedUtc: '2026-04-01T13:00:05Z', receivedUtc: '2026-04-01T13:00:20Z', alreadyStored: false,
});

beforeEach(async () => {
  seed();
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'hh-auto-'));
  root = path.join(base, 'store');
  await fs.mkdir(root, { mode: 0o700 });
  await storeReport(V2(), { root });
  await storeReport(CTL(), { root });
});
afterEach(async () => { await fs.rm(base, { recursive: true, force: true }); });

let inflight: string[] = [];
const common = (over: Record<string, unknown> = {}) => ({ supabase: db.client(), scope: SCOPE, now: NOW, attemptId: randomUUID(), start: START, approved: NO_ITEMS, store: { root }, ...over });
const preflight = (over: Record<string, unknown> = {}) => ibkrAutoPreflight(common(over) as Parameters<typeof ibkrAutoPreflight>[0]);
const attempt = (over: Record<string, unknown> = {}) => {
  inflight = [];
  return ibkrAutoAttempt({ ...common(), v2: fetched(V2()), control: fetched(CTL()), beforeCommit: (i: { runId: string }) => { inflight.push(i.runId); }, ...over } as Parameters<typeof ibkrAutoAttempt>[0]);
};
const automatedRuns = () => db.t.import_runs.filter((r) => r.origin === 'automated');
const importedRows = () => db.t.transactions.filter((t) => t.source_key);
/** A client whose ingest_commit call is followed by `after` (run once), to simulate what happens straight after the commit. */
function afterCommit(after: () => void | Promise<void>, lose = false) {
  const b = db.client();
  let done = false;
  return { ...b, rpc: async (name: string, a: unknown) => {
    const res = await b.rpc(name, a);
    if (name === 'ingest_commit' && !done) { done = true; await after(); if (lose) return { data: null, error: { message: 'network: reply lost' } }; }
    return res;
  } };
}
/** A client that loses the database for good straight after the commit (as if the connection or process died). */
function deadAfterCommit() {
  const b = db.client();
  let dead = false;
  const down = () => { throw new Error('connection lost'); };
  return { ...b,
    from: (t: string) => (dead ? down() : b.from(t)),
    rpc: async (name: string, a: unknown) => {
      if (dead) down();
      const res = await b.rpc(name, a);
      if (name === 'ingest_commit') { dead = true; return { data: null, error: { message: 'network: reply lost' } }; }
      return res;
    } };
}
const editNotes = (i = 0) => { db.t.transactions[i] = { ...db.t.transactions[i], notes: `edited elsewhere ${randomUUID()}` }; };

// ---------------------------------------------------------------- pure rules

describe('the expected completed reporting date and the skip rule', () => {
  it('is the last business day before today (weekends, UK and US holidays skipped)', () => {
    expect(expectedReportingDate('2026-04-01')).toBe('2026-03-31'); // Wednesday -> Tuesday
    expect(expectedReportingDate('2026-03-30')).toBe('2026-03-27'); // Monday -> Friday
    expect(expectedReportingDate('2026-03-29')).toBe('2026-03-27'); // Sunday -> Friday
    expect(expectedReportingDate('2026-04-07')).toBe('2026-04-02'); // after Good Friday and Easter Monday
    expect(expectedReportingDate('2026-12-29')).toBe('2026-12-24'); // after Christmas and Boxing Day (substitute)
    expect(() => expectedReportingDate('1 April')).toThrow();
  });
  const ok = (over: Partial<BindingRecord> = {}) => ({ status: 'ok', reconciliationDate: D, controlGeneratedDate: '2026-04-01', ledgerFingerprint: 'f'.repeat(64), ...over } as BindingRecord);
  it('skips only with an OK binding for the expected date or later, from a control report generated today, on unchanged data', () => {
    expect(skipDecision(ok(), '2026-04-01', 'f'.repeat(64))).toMatchObject({ skip: true, expectedDate: D });
    expect(skipDecision(null, '2026-04-01', 'f'.repeat(64)).skip).toBe(false);
    expect(skipDecision(ok({ status: 'mismatch' }), '2026-04-01', 'f'.repeat(64)).skip).toBe(false);
    expect(skipDecision(ok({ reconciliationDate: '2026-03-30' }), '2026-04-01', 'f'.repeat(64)).reason).toMatch(/before the expected 2026-03-31/);
    expect(skipDecision(ok({ controlGeneratedDate: '2026-03-31' }), '2026-04-01', 'f'.repeat(64)).reason).toMatch(/not today/);
    expect(skipDecision(ok(), '2026-04-01', 'e'.repeat(64)).reason).toMatch(/data has changed/);
  });
});

describe('notification rules', () => {
  it('conditions that need the owner are sent at once', () => {
    for (const [r, e] of [['reconciliation_mismatch', 'reconciliation_mismatch'], ['new_reconciling_item', 'new_reconciling_item'], ['retrieval_permanent', 'access_rejected'],
      ['no_held_run', 'held_run'], ['readback_mismatch', 'held_run'], ['needs_assets', 'action_new_asset'], ['no_security_transfers', 'action_transfer'],
      ['coverage_gap_before_report', 'coverage_gap'], ['IBKR.report_malformed', 'report_refused'], ['recovery_failed', 'recovery_failed'],
      ['plan_ready', 'action_review'], ['engine_self_check', 'attempt_failed'], ['something_never_seen', 'attempt_failed'],
      ['insertion_hold', 'action_review'], ['insertion_hold_pending', 'action_review'], ['hold_plan_changed', 'action_review']] as const) {
      expect(notificationFor([r]), r).toEqual({ event: e, timing: 'prompt' });
    }
  });
  it('retryable failures only after the final attempt; pause and paused attempts are silent', () => {
    for (const r of ['retrieval_temporary', 'reports_not_aligned', 'ledger_changed', 'automation_state_changed', 'data_changed_after_import', 'data_unchanged_during_attempt', 'run_in_progress', 'status_unverified', 'attempt_error', '40P01', '40001']) {
      expect(notificationFor([r])?.timing, r).toBe('final');
    }
    expect(notificationFor(['automation_paused'])).toBeNull();
    expect(notificationFor(['automation_not_paused'])).toBeNull();
    expect(notificationFor(['automation_not_paused', 'no_held_run'])).toEqual({ event: 'held_run', timing: 'prompt' });
    expect(notificationFor(['reports_not_aligned', 'needs_assets'])).toEqual({ event: 'action_new_asset', timing: 'prompt' }); // prompt outranks retryable
  });
});

// ---------------------------------------------------------------- the attempt

describe('auto attempt: success, binding and the skip rule', () => {
  it('imports through the normal confirm, then records an OK binding equal to the projection', async () => {
    expect((await preflight()).outcome).toBe('proceed');
    const r = await attempt();
    expect(r).toMatchObject({ outcome: 'imported', reasons: [], reconciliationDate: D, bindingDeferred: null, failedRunId: null, pause: null });
    expect(r.notification).toEqual({ event: 'daily_success', timing: 'final' });
    expect(importedRows()).toHaveLength(3);
    const [run] = automatedRuns();
    expect(run).toMatchObject({ id: r.commit!.runId, status: 'complete', broker: 'IBKR' });
    expect(inflight).toEqual([run.id]); // the in-flight record was written before the commit
    const ledger = readLedger(run)!;
    expect(ledger.before).toBe(r.observe!.dataFingerprint.before);
    const b = readBinding(run)!;
    expect(b).toMatchObject({ status: 'ok', reconciliationDate: D, recovered: false, dataAsCommitted: true, equalsProjection: { ok: true, differences: [] },
      readBack: null, controlGeneratedDate: '2026-04-01', ledgerFingerprint: ledger.after });
    expect(run.reconciliation.report.automation).toMatchObject({ kind: 'ibkr-automation', v2Sha256: sha(V2()), controlSha256: sha(CTL()), reconciliationDate: D });
    // The guard was passed to the database: the decision head (none) and the fingerprint the projection used.
    expect(db.rpcCalls.at(-1).p_automation).toEqual({ decision_head: null, ledger_fingerprint: ledger.before });
    // The import page's "last binding reconciliation" now shows it.
    expect(await lastBindingReconciliation(db.client(), U)).toMatchObject({ reconciliationDate: D });
    expect(JSON.stringify(r)).not.toMatch(new RegExp(`${ISA_NO}|${TRD_NO}`));
  });
  it('then skips the next attempt the same day; any data change makes it attempt again', async () => {
    await attempt();
    const p = await preflight();
    expect(p).toMatchObject({ outcome: 'skipped', skip: { skip: true, expectedDate: D } });
    expect(p.notification).toBeNull();
    editNotes(0);
    expect(await preflight()).toMatchObject({ outcome: 'proceed', skip: { skip: false, reason: expect.stringMatching(/data has changed/) } });
  });
  it('on the next day the same binding is not enough (the control report was not generated that day)', async () => {
    await attempt();
    const p = await preflight({ now: new Date('2026-04-02T15:00:00Z') });
    expect(p).toMatchObject({ outcome: 'proceed', skip: { skip: false, expectedDate: '2026-04-01' } });
  });
  it('a duplicate attempt with the same reports imports nothing and records "nothing new" with its own OK binding', async () => {
    await attempt();
    const r = await attempt();
    expect(r).toMatchObject({ outcome: 'nothing_new', commit: { status: 'nothing_new' } });
    expect(importedRows()).toHaveLength(3);
    expect(automatedRuns().map((x) => readBinding(x)?.status)).toEqual(['ok', 'ok']);
  });
  it('a lost database reply after a successful commit is recovered by the same confirm, then bound', async () => {
    const r = await attempt({ supabase: afterCommit(() => undefined, true) });
    expect(r).toMatchObject({ outcome: 'imported', binding: { status: 'ok', dataAsCommitted: true } });
    expect(importedRows()).toHaveLength(3);
  });
});

describe('auto attempt: pause enforcement and the commit guard', () => {
  it('while paused: checks, records a failed attempt, never commits, sends nothing', async () => {
    await recordPause(db.client(), { userId: U, broker: 'IBKR', actor: 'owner', reasonCode: 'manual', expectedHeadId: null });
    const r = await attempt();
    expect(r).toMatchObject({ outcome: 'paused', commit: null, notification: null });
    expect(inflight).toEqual([]);
    expect(importedRows()).toHaveLength(0);
    expect(db.rpcCalls.filter((c) => c.p_rows)).toHaveLength(0);
    expect(automatedRuns()).toEqual([expect.objectContaining({ status: 'failed', error_code: 'automation_not_paused' })]);
  });
  it('a pause recorded after the check but before the commit is enforced by the database: nothing written', async () => {
    db.beforeRpc = (name) => {
      if (name !== 'ingest_commit') return;
      db.t.automation_decisions.push({ id: randomUUID(), user_id: U, broker: 'IBKR', kind: 'pause', actor: 'owner', follows: null, reason_code: 'manual', run_id: null, created_at: NOW.toISOString() });
    };
    const r = await attempt();
    expect(r).toMatchObject({ outcome: 'paused', reasons: ['automation_paused'], commit: { status: 'failed', code: 'automation_paused' } });
    expect(r.notification).toBeNull();
    expect(importedRows()).toHaveLength(0);
    expect(automatedRuns()).toEqual([expect.objectContaining({ status: 'failed', error_code: 'automation_paused' })]);
  });
  it('a pause and resume recorded after the check also refuses the commit (the decision head moved)', async () => {
    const pid = (await recordPause(db.client(), { userId: U, broker: 'IBKR', actor: 'owner', reasonCode: 'manual', expectedHeadId: null }) as { decision: { id: string } }).decision.id;
    expect((await recordResume(db.client(), { userId: U, broker: 'IBKR', pauseId: pid, reasonCode: 'manual', note: 'checked', details: {} })).ok).toBe(true);
    db.beforeRpc = (name) => {
      if (name !== 'ingest_commit' || db.t.automation_decisions.length > 2) return;
      const head = db.decisionHead(U, 'IBKR')!;
      const p2 = { id: randomUUID(), user_id: U, broker: 'IBKR', kind: 'pause', actor: 'owner', follows: head.id, reason_code: 'manual', run_id: null, created_at: NOW.toISOString() };
      db.t.automation_decisions.push(p2, { ...p2, id: randomUUID(), kind: 'resume', follows: p2.id });
    };
    const r = await attempt();
    expect(r).toMatchObject({ outcome: 'stopped', reasons: ['automation_state_changed'] });
    expect(r.notification).toEqual({ event: 'attempt_failed', timing: 'final' });
    expect(importedRows()).toHaveLength(0);
  });
  it('a data change after the projection that does not alter the plan still refuses the commit (ledger_changed)', async () => {
    db.beforeRpc = (name) => { if (name === 'ingest_commit') editNotes(1); };
    const r = await attempt();
    expect(r).toMatchObject({ outcome: 'stopped', reasons: ['ledger_changed'], commit: { status: 'failed', code: 'ledger_changed' } });
    expect(r.notification).toEqual({ event: 'attempt_failed', timing: 'final' });
    expect(importedRows()).toHaveLength(0);
    expect(automatedRuns().every((x) => !readBinding(x))).toBe(true);
  });
  it('if the in-flight record cannot be written, nothing is committed', async () => {
    const r = await attempt({ beforeCommit: () => { throw new Error('disk full'); } });
    expect(r).toMatchObject({ outcome: 'stopped', reasons: ['attempt_error'], commit: null, inflightRunId: null });
    expect(importedRows()).toHaveLength(0);
  });
});

describe('auto attempt: stops and pauses before any write', () => {
  it('a projected mismatch pauses automation (job pause following the head it saw) and notifies at once', async () => {
    seed(100); // HoldingsHub cash differs from IBKR
    const r = await attempt();
    expect(r).toMatchObject({ outcome: 'paused', commit: null, pause: { requested: 'reconciliation_mismatch', recorded: true } });
    expect(r.reasons[0]).toBe('reconciliation_mismatch');
    expect(r.notification).toEqual({ event: 'reconciliation_mismatch', timing: 'prompt' });
    expect(importedRows()).toHaveLength(0);
    const ps = await readPauseState(db.client(), U, 'IBKR');
    expect(ps.paused).toMatchObject({ actor: 'job', reason_code: 'reconciliation_mismatch', follows: null });
  });
  it('a held run stops the attempt and notifies at once', async () => {
    db.t.import_runs.push({ id: randomUUID(), user_id: U, broker: 'IBKR', origin: 'manual', status: 'held', portfolio_ids: [PISA], created_at: NOW.toISOString() });
    const r = await attempt();
    expect(r).toMatchObject({ outcome: 'stopped', commit: null });
    expect(r.reasons).toContain('no_held_run');
    expect(r.notification).toEqual({ event: 'held_run', timing: 'prompt' });
  });
  it('never goes back before the last OK binding (reports_not_aligned, retryable)', async () => {
    await attempt();
    const run = automatedRuns()[0];
    run.reconciliation.binding.reconciliationDate = '2026-04-15';
    const r = await attempt();
    expect(r).toMatchObject({ outcome: 'stopped', reasons: ['reports_not_aligned'], commit: null });
    expect(r.notification).toEqual({ event: 'reports_not_aligned', timing: 'final' });
  });
  it('a started automated run (another attempt in progress) stops the preflight', async () => {
    db.t.import_runs.push({ id: randomUUID(), user_id: U, broker: 'IBKR', origin: 'automated', status: 'started', portfolio_ids: [PISA, PTRD], created_at: NOW.toISOString() });
    const p = await preflight();
    expect(p).toMatchObject({ outcome: 'stopped', reasons: ['run_in_progress'] });
  });
});

// ---------------------------------------------------------------- interruption and recovery

describe('binding only on the data as committed; recovery before anything else', () => {
  it('data changed between the commit and the binding: no binding, run stays unreconciled, no skip, nothing else imported', async () => {
    const r = await attempt({ supabase: afterCommit(() => editNotes(0)) });
    expect(r).toMatchObject({ outcome: 'stopped', reasons: ['data_changed_after_import'], binding: null });
    expect(r.notification).toEqual({ event: 'attempt_failed', timing: 'final' });
    const run = automatedRuns()[0];
    expect(run.status).toBe('complete');
    expect(readBinding(run)).toBeNull();
    expect(await lastBindingReconciliation(db.client(), U)).toBeNull(); // the baseline did not move
  });
  it('data changed during the binding read itself: no binding either', async () => {
    const b = db.client();
    let committed = false; let n = 0;
    const racing = { ...b, rpc: async (name: string, a: unknown) => {
      const res = await b.rpc(name, a);
      if (name === 'ingest_commit') committed = true;
      else if (name === 'ledger_fingerprint' && committed && ++n === 1) editNotes(0); // after the binding's first fingerprint
      return res;
    } };
    const r = await attempt({ supabase: racing });
    expect(r).toMatchObject({ outcome: 'stopped', reasons: ['data_changed_after_import'], binding: null });
    expect(readBinding(automatedRuns()[0])).toBeNull();
  });
  it('a binding is written once, only on a successful automated run', async () => {
    await attempt();
    const run = automatedRuns()[0];
    const first = JSON.stringify(readBinding(run));
    const other = { ...readBinding(run)!, status: 'mismatch' as const, attemptId: 'later' };
    expect(await recordBinding(db.client(), U, run.id, other)).toBe(false);
    expect(JSON.stringify(readBinding(automatedRuns()[0]))).toBe(first);
    const manual = { id: randomUUID(), user_id: U, broker: 'IBKR', origin: 'manual', status: 'complete', portfolio_ids: [PISA], reconciliation: null, created_at: NOW.toISOString() };
    const failed = { ...manual, id: randomUUID(), origin: 'automated', status: 'failed' };
    db.t.import_runs.push(manual, failed);
    expect(await recordBinding(db.client(), U, manual.id, other)).toBe(false);
    expect(await recordBinding(db.client(), U, failed.id, other)).toBe(false);
    expect(manual.reconciliation).toBeNull();
    expect(failed.reconciliation).toBeNull();
  });
  it('the next attempt recovers that run first: rows verified, reconciled as the data now is (no projection comparison)', async () => {
    await attempt({ supabase: afterCommit(() => editNotes(0)) });
    const p = await preflight();
    expect(p.recovery).toEqual([expect.objectContaining({ result: 'bound', code: null })]);
    const b = readBinding(automatedRuns()[0])!;
    expect(b).toMatchObject({ status: 'ok', recovered: true, dataAsCommitted: false, equalsProjection: null, readBack: { ok: true, expectedRows: 3, findings: 0 } });
    expect(p.outcome).toBe('skipped'); // reconciled today on today's control report, data unchanged since
  });
  it('the database unreachable straight after the commit (no binding): the next attempt finishes and binds that run as committed', async () => {
    const r = await attempt({ supabase: deadAfterCommit() });
    expect(r).toMatchObject({ outcome: 'stopped', reasons: ['status_unverified'], binding: null });
    expect(r.notification).toEqual({ event: 'attempt_failed', timing: 'final' });
    expect(automatedRuns()[0].status).toBe('committed'); // transfers step and binding never ran
    const run = automatedRuns()[0];
    expect(readBinding(run)).toBeNull();
    // As the database returns it: jsonb reorders object keys (the recovery compares the stored projection exactly, ignoring key order).
    const reorder = (v: any): any => (Array.isArray(v) ? v.map(reorder) : v && typeof v === 'object'
      ? Object.fromEntries(Object.keys(v).reverse().map((k) => [k, reorder(v[k])])) : v);
    run.reconciliation = reorder(run.reconciliation);
    const p = await preflight();
    expect(p.recovery).toEqual([expect.objectContaining({ runId: run.id, result: 'bound' })]);
    expect(readBinding(automatedRuns()[0])).toMatchObject({ status: 'ok', recovered: true, dataAsCommitted: true, equalsProjection: { ok: true } });
    expect(importedRows()).toHaveLength(3);
  });
  it('recovery that finds the run\'s own rows altered stops everything until resolved; the run is never discarded', async () => {
    await attempt({ supabase: afterCommit(() => editNotes(0)) });
    const imported = importedRows()[0];
    imported.quantity = Number(imported.quantity) + 1;
    for (let i = 0; i < 2; i++) {
      const p = await preflight();
      expect(p).toMatchObject({ outcome: 'stopped', reasons: ['recovery_failed'], skip: null });
      expect(p.notification).toEqual({ event: 'recovery_failed', timing: 'prompt' });
      expect(readBinding(automatedRuns()[0])).toBeNull();
    }
  });
  it('recovery whose binding does not reconcile records it and pauses automation', async () => {
    await attempt({ supabase: afterCommit(() => editNotes(0)) });
    db.t.transactions.find((t) => t.portfolio_id === PTRD && t.type === 'DEP' && !t.source_key)!.cash_value = 100;
    const p = await preflight();
    expect(p).toMatchObject({ outcome: 'paused', reasons: ['reconciliation_mismatch'] });
    expect(p.notification).toEqual({ event: 'reconciliation_mismatch', timing: 'prompt' });
    expect(readBinding(automatedRuns()[0])).toMatchObject({ status: 'mismatch', recovered: true });
    expect((await readPauseState(db.client(), U, 'IBKR')).paused).toMatchObject({ actor: 'job', reason_code: 'reconciliation_mismatch' });
    expect(await lastBindingReconciliation(db.client(), U)).toBeNull();
  });
  it('recovery cannot proceed without the run\'s stored reports', async () => {
    await attempt({ supabase: afterCommit(() => editNotes(0)) });
    await fs.rm(root, { recursive: true, force: true });
    await fs.mkdir(root, { mode: 0o700 });
    const p = await preflight();
    expect(p).toMatchObject({ outcome: 'stopped', reasons: ['recovery_failed'] });
    expect(readBinding(automatedRuns()[0])).toBeNull();
  });
});

describe('Step 6: one-time hold before the first genuine automatic insertion', () => {
  const HOLD = { insertionHold: { mode: 'hold' as const } };
  it('holds new transactions: nothing imported, no commit, the exact report and plan recorded, review notified at once', async () => {
    const r = await attempt(HOLD);
    expect(r).toMatchObject({ outcome: 'stopped', reasons: ['insertion_hold'], commit: null, binding: null, inflightRunId: null });
    expect(r.notification).toEqual({ event: 'action_review', timing: 'prompt' });
    expect(r.hold).toMatchObject({ v2Sha256: sha(V2()), controlSha256: sha(CTL()), planFingerprint: r.observe!.plan!.fingerprint, newRows: 3, reconciliationDate: D });
    expect(inflight).toEqual([]);
    expect(importedRows()).toHaveLength(0);
    expect(db.rpcCalls.filter((c) => c.p_rows)).toHaveLength(0);
    expect(automatedRuns()).toEqual([expect.objectContaining({ status: 'failed', error_code: 'insertion_hold' })]);
  });
  it('the held plan fingerprint is exactly the one the import page preview shows for that report', async () => {
    const r = await attempt(HOLD);
    const p = await previewIbkrImport({ supabase: db.client(), userId: U, now: NOW, report: { bytes: V2(), sha256: sha(V2()) } });
    expect(p.report?.sha256).toBe(r.hold!.v2Sha256);
    expect(p.fingerprint).toBe(r.hold!.planFingerprint);
  });
  it('does not hold when there is nothing new (bound normally)', async () => {
    await attempt();
    const r = await attempt(HOLD);
    expect(r).toMatchObject({ outcome: 'nothing_new', hold: null, binding: { status: 'ok' } });
  });
  it('a release with exactly the approved plan imports and binds as usual', async () => {
    const held = await attempt(HOLD);
    const r = await attempt({ insertionHold: { mode: 'release', planFingerprint: held.hold!.planFingerprint } });
    expect(r).toMatchObject({ outcome: 'imported', hold: null, binding: { status: 'ok', equalsProjection: { ok: true } } });
    expect(r.commit!.counts).toMatchObject({ inserted: 3 });
    expect(importedRows()).toHaveLength(3);
  });
  it('a release refuses a plan that is not exactly the approved one: nothing imported', async () => {
    await attempt(HOLD);
    const r = await attempt({ insertionHold: { mode: 'release', planFingerprint: '0'.repeat(64) } });
    expect(r).toMatchObject({ outcome: 'stopped', reasons: ['hold_plan_changed'], commit: null });
    expect(r.notification).toEqual({ event: 'action_review', timing: 'prompt' });
    expect(importedRows()).toHaveLength(0);
  });
  it('a release refuses when the data changed the plan in the meantime (here: the rows were imported manually)', async () => {
    const held = await attempt(HOLD);
    const p: any = await planIbkrReportReadOnly({ supabase: db.client(), userId: U, now: NOW, bytes: V2() });
    await confirmIngest({ supabase: db.client(), userId: U, runId: randomUUID(), approvedFingerprint: p.plan.fingerprint, origin: 'manual', broker: 'IBKR',
      coverage: { from: p.period.from, to: p.period.to, completeThrough: p.period.to }, coverageSource: 'report_metadata',
      portfolioIds: p.portfolios.map((x: any) => x.id), rows: p.rows, report: { sha256: sha(V2()), filename: 't', path: 'mem' }, now: () => NOW.getTime() });
    const r = await attempt({ insertionHold: { mode: 'release', planFingerprint: held.hold!.planFingerprint } });
    expect(r).toMatchObject({ outcome: 'stopped', reasons: ['hold_plan_changed'], commit: null });
    expect(importedRows()).toHaveLength(3); // only the manual import's rows
  });
});

describe('manual import is unchanged by the guard', () => {
  it('a manual run never carries the guard; an automated run always does', async () => {
    const common = { supabase: db.client(), userId: U, approvedFingerprint: 'f', broker: 'IBKR' as const, coverage: { from: '2026-03-01', to: D, completeThrough: D },
      coverageSource: 'report_metadata' as const, portfolioIds: [PISA], rows: [], report: { sha256: 'a'.repeat(64), filename: 't', path: 'mem' }, now: () => NOW.getTime() };
    const guard = { decisionHeadId: null, ledgerFingerprint: 'f'.repeat(64) };
    expect(await confirmIngest({ ...common, runId: randomUUID(), origin: 'manual', automationGuard: guard })).toMatchObject({ status: 'refused', code: 'invalid_request' });
    expect(await confirmIngest({ ...common, runId: randomUUID(), origin: 'automated' })).toMatchObject({ status: 'refused', code: 'invalid_request' });
    expect(db.rpcCalls).toHaveLength(0);
  });
});
