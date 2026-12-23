// IBKR automation status, pause, resume and held-run resolution — broker
// ingestion step 4, Step 4. Synthetic reports, in-memory fake database and a
// temporary report store; no real database, report or network.
// docs/BROKER-INGESTION-DESIGN.md §17.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FakeDb } from './fakeSupabase';
import { ISA_NO, TRD_NO } from './ibkrFixtures';
import { controlBytes, v2Report, CONTROL_ACCOUNTS, MATERIAL_FX_ACCOUNTS, NO_ITEMS, D, NOW, PISA, PTRD, ACME, POLB, ANCHOR_DATE } from './ibkrControlFixtures';

vi.mock('yahoo-finance2', () => ({ default: { quoteSummary: async () => { throw new Error('offline in tests'); } } }));
vi.mock('@/lib/logo', () => ({ fetchCompanyWeburlFromFinnhub: async () => null }));
vi.mock('@/lib/newAssetDomainEnrichment', () => ({ enrichNewAssetDomain: async () => undefined }));

import {
  automationOverview, runCheck, pauseAutomation, resumeAutomation, verifyHeldRun, resolveHeldRun, attemptFailureToReport, lastBindingReconciliation,
  type ControlContext,
} from '@/lib/ingest/ibkrAutomationControl';
import { readPauseState, recordPause, recordResume, readApprovedItems, cleanNote } from '@/lib/ingest/automationDecisions';
import { businessDaysMissed, reconciliationOverdue, ukDate } from '@/lib/ingest/automationCalendar';
import { storeReport, writeAutomationStatus, readAutomationStatus, type AutomationStatus } from '@/lib/ingest/reportStore';
import { planIbkrReportReadOnly } from '@/lib/ingest/ibkrImport';
import { confirmIngest } from '@/lib/ingest/commit';

const U = '00000000-0000-0000-0000-0000000000a1';
const OTHER = '00000000-0000-0000-0000-0000000000a2';
const CASH = '00000000-0000-0000-0000-0000000000c1';
const START = {
  date: ANCHOR_DATE, source: 'synthetic start',
  balances: { 'IBKR ISA STK': { GBP: '500' }, 'IBKR TRD STK': { GBP: '10', USD: '200' } },
  acceptedResiduals: { reconciliationDate: '2026-03-30', residuals: {} },
};
// A material FX Balances quantity discrepancy (0.01 USD, effect -0.008 GBP; useMaterialControl) whose approved value (0.009) has changed.
// Under half a penny a change is recorded only (standard of 2026-12-23), so these tests need a material one.
const CHANGED_FX = { ...NO_ITEMS, fxQuantity: [{ portfolio: 'IBKR TRD STK', currency: 'USD', discrepancy: '0.009', recordedFor: D, approved: 'test' }] };
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

let db: FakeDb;
let base: string;
let root: string;
let v2Sha: string;
let controlSha: string;

function seed() {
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
  db.t.transactions.push(tx(PTRD, CASH, 'DEP', '2026-02-01', 167.44, 167.44), tx(PISA, CASH, 'DEP', '2026-02-01', 500, 500), tx(PISA, POLB, 'BUY', '2026-01-15', 1000, 0));
}

const status = (over: Partial<AutomationStatus> = {}): AutomationStatus => ({
  kind: 'ibkr-automation-status', version: 1, ownerUserId: U, mode: 'observe',
  scope: { portfolios: [{ id: PISA, importName: 'IBKR ISA STK' }, { id: PTRD, importName: 'IBKR TRD STK' }] },
  lastAttempt: { attemptId: 'a1', finishedAtUtc: NOW.toISOString(), outcome: 'would_import', reasons: [], reconciliationDate: D, projectionPassed: true, finalOfDay: false },
  lastProjectionPassed: { reconciliationDate: D, atUtc: NOW.toISOString(), attemptId: 'a1' },
  reports: { v2Sha256: v2Sha, controlSha256: controlSha, receivedAtUtc: NOW.toISOString() },
  ...over,
});

beforeEach(async () => {
  seed();
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'hh-automation-'));
  root = path.join(base, 'store');
  await fs.mkdir(root, { mode: 0o700 });
  const v2 = v2Report(); const control = controlBytes(CONTROL_ACCOUNTS(), { date: D });
  v2Sha = sha(v2); controlSha = sha(control);
  await storeReport(v2, { root }); await storeReport(control, { root });
  await writeAutomationStatus(status(), { root });
});
afterEach(async () => { await fs.rm(base, { recursive: true, force: true }); });
async function useMaterialControl() {
  const control = controlBytes(MATERIAL_FX_ACCOUNTS(), { date: D });
  controlSha = sha(control);
  await storeReport(control, { root });
  await writeAutomationStatus(status(), { root });
}

const ctx = (over: Partial<ControlContext> = {}): ControlContext => ({ supabase: db.client(), userId: U, now: NOW, store: { root }, start: START, approved: NO_ITEMS, ...over });

async function pauseAsJob(reason = 'reconciliation_mismatch') {
  const w = await recordPause(db.client(), { userId: U, broker: 'IBKR', actor: 'job', reasonCode: reason, expectedHeadId: (await readPauseState(db.client(), U, 'IBKR')).head?.id ?? null });
  if (!w.ok) throw new Error('pause not recorded');
  return w.decision.id;
}

// ---------------------------------------------------------------- calendar

describe('overdue rule: three business days, weekends and UK/US holidays excluded', () => {
  it('uses the UK date (BST and GMT)', () => {
    expect(ukDate(new Date('2026-07-01T23:30:00Z'))).toBe('2026-07-02'); // BST
    expect(ukDate(new Date('2026-12-01T23:30:00Z'))).toBe('2026-12-01'); // GMT
  });
  it('counts only business days strictly between the last reconciled date and today', () => {
    expect(businessDaysMissed('2026-12-14', '2026-12-15')).toBe(0); // reconciled Monday, today Tuesday
    expect(businessDaysMissed('2026-12-11', '2026-12-14')).toBe(0); // Friday -> Monday: the weekend never counts
    expect(businessDaysMissed('2026-12-11', '2026-12-17')).toBe(3); // Mon, Tue, Wed missed
  });
  it('Christmas 2026: holidays and the UK substitute day do not count', () => {
    // Last reconciled Thu 24-12. Fri 25 (Christmas, both), Mon 28 (UK Boxing Day substitute), Fri 1 Jan (both) are not business days.
    expect(businessDaysMissed('2026-12-24', '2026-12-30')).toBe(1); // Tue 29
    expect(businessDaysMissed('2026-12-24', '2026-12-31')).toBe(2); // + Wed 30
    expect(reconciliationOverdue('2026-12-24', new Date('2026-12-31T12:00:00Z')).overdue).toBe(false);
    expect(reconciliationOverdue('2026-12-24', new Date('2027-01-01T12:00:00Z'))).toEqual({ overdue: true, missed: 3 });
  });
  it('holidays between business days are skipped too, not only at the start', () => {
    // Last reconciled Wed 23-12; today Wed 30-12: Thu 24 and Tue 29 are business days; Fri 25 and Mon 28 are not.
    expect(businessDaysMissed('2026-12-23', '2026-12-30')).toBe(2);
    // Easter 2027: last Thu 25-03; Good Friday 26-03 (both) and Easter Monday 29-03 (UK) are skipped; today Thu 01-04 -> Tue 30, Wed 31.
    expect(businessDaysMissed('2027-03-25', '2027-04-01')).toBe(2);
  });
  it('nothing reconciled yet is never "overdue"', () => {
    expect(reconciliationOverdue(null, NOW)).toEqual({ overdue: false, missed: 0 });
  });
});

// ---------------------------------------------------------------- decisions

describe('recorded decisions: one chain, exact predecessor, add-only semantics', () => {
  it('follows the chain to the current state', async () => {
    expect(await readPauseState(db.client(), U, 'IBKR')).toEqual({ head: null, paused: null });
    const p = await pauseAsJob();
    expect((await readPauseState(db.client(), U, 'IBKR')).paused!.id).toBe(p);
    const r = await recordResume(db.client(), { userId: U, broker: 'IBKR', pauseId: p, reasonCode: 'checked', note: 'ok', details: {} });
    expect(r.ok).toBe(true);
    const s = await readPauseState(db.client(), U, 'IBKR');
    expect(s.paused).toBeNull();
    expect(s.head!.kind).toBe('resume');
  });
  it('a pause based on an out-of-date view, or a second pause, is refused', async () => {
    await pauseAsJob();
    expect(await recordPause(db.client(), { userId: U, broker: 'IBKR', actor: 'owner', reasonCode: 'manual', expectedHeadId: null })).toMatchObject({ ok: false, code: 'changed' });
    const head = (await readPauseState(db.client(), U, 'IBKR')).head!.id;
    expect(await recordPause(db.client(), { userId: U, broker: 'IBKR', actor: 'owner', reasonCode: 'manual', expectedHeadId: head })).toMatchObject({ ok: false, code: 'already_paused' });
  });
  it('a resume of a pause that is no longer current is refused; a simultaneous second successor is refused by the database', async () => {
    const p1 = await pauseAsJob();
    expect((await recordResume(db.client(), { userId: U, broker: 'IBKR', pauseId: p1, reasonCode: 'checked', note: 'n', details: {} })).ok).toBe(true);
    const p2 = await pauseAsJob();
    expect(await recordResume(db.client(), { userId: U, broker: 'IBKR', pauseId: p1, reasonCode: 'checked', note: 'n', details: {} })).toMatchObject({ ok: false, code: 'changed' });
    // The race: the job inserts a pause after the resume read the state (simulated by the database rule).
    db.t.automation_decisions.push({ id: randomUUID(), user_id: U, broker: 'IBKR', kind: 'resume', actor: 'owner', follows: p2, run_id: null, reason_code: 'checked', note: 'x', details: {}, created_at: NOW.toISOString() });
    const raced = await db.client().from('automation_decisions').insert({ user_id: U, broker: 'IBKR', kind: 'resume', actor: 'owner', follows: p2, reason_code: 'checked', note: 'y', details: {} });
    expect(raced.error.code).toBe('23505');
  });
  it('a resume needs a note; notes are trimmed and limited', async () => {
    const p = await pauseAsJob();
    expect(await recordResume(db.client(), { userId: U, broker: 'IBKR', pauseId: p, reasonCode: 'checked', note: '   ', details: {} })).toMatchObject({ ok: false, code: 'invalid' });
    expect(cleanNote('  x  ', true)).toBe('x');
    expect(cleanNote('x'.repeat(1001), true)).toBeUndefined();
    expect(cleanNote(undefined, false)).toBeNull();
  });
  it('approved items are read from resume decisions only', async () => {
    const p = await pauseAsJob();
    await recordResume(db.client(), { userId: U, broker: 'IBKR', pauseId: p, reasonCode: 'approved_items', note: 'n', details: { approvedItems: [{ a: 1 }] } });
    expect((await readApprovedItems(db.client(), U, 'IBKR')).map((x) => x.item)).toEqual([{ a: 1 }]);
    expect(await readApprovedItems(db.client(), OTHER, 'IBKR')).toEqual([]);
  });
});

// ---------------------------------------------------------------- overview and owner rule

describe('overview: owner only, exceptions only when relevant', () => {
  it('the owner sees the automation; with nothing wrong there is no exception', async () => {
    const o = await automationOverview(ctx());
    expect(o.automation).toMatchObject({ mode: 'observe', paused: null, lastReconciled: null, lastProjectionPassed: { reconciliationDate: D } });
    expect(o.exceptions).toEqual([]);
    expect(o.heldRuns).toEqual([]);
  });
  it('another user sees nothing of the automation (same as none at all)', async () => {
    const o = await automationOverview(ctx({ userId: OTHER }));
    expect(o).toEqual({ automation: null, heldRuns: [], exceptions: [] });
    expect(await runCheck(ctx({ userId: OTHER }))).toMatchObject({ ok: false, code: 'not_available' });
    expect(await pauseAutomation(ctx({ userId: OTHER }), { expectedHeadId: null })).toMatchObject({ ok: false, code: 'not_available', status: 404 });
    expect(await resumeAutomation(ctx({ userId: OTHER }), { pauseId: 'x', note: 'n' })).toMatchObject({ ok: false, code: 'not_available', status: 404 });
  });
  it('an unsafe status record is treated as none (and logged)', async () => {
    await fs.chmod(path.join(root, 'automation-status-ibkr.json'), 0o644);
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await automationOverview(ctx())).automation).toBeNull();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
  it('a pause, a held run, and a failed final attempt are exceptions', async () => {
    await pauseAsJob();
    db.t.import_runs.push({ id: randomUUID(), user_id: U, broker: 'IBKR', origin: 'manual', status: 'held', portfolio_ids: [PISA], error_code: 'readback_mismatch',
      error_message: 'm', reconciliation: { readback: { ok: false, problems: ['k: stored values differ from the plan.'] } }, transfer_transaction_ids: [], created_at: NOW.toISOString() });
    const o = await automationOverview(ctx());
    expect(o.exceptions.map((e) => e.kind)).toEqual(['held_run', 'paused']);
    expect(o.heldRuns[0]).toMatchObject({ portfolios: ['IBKR ISA STK (synthetic)'], reasonCode: 'readback_mismatch', details: { readbackProblems: ['k: stored values differ from the plan.'] } });
  });
  it('a failed attempt is reported only after the final attempt or once the UK day has passed, and not for pause/held-run stops', () => {
    const a = status().lastAttempt;
    const failed = { ...a, outcome: 'would_stop', reasons: ['reports_not_aligned'], projectionPassed: false };
    expect(attemptFailureToReport(failed, NOW)).toBe(false);
    expect(attemptFailureToReport({ ...failed, finalOfDay: true }, NOW)).toBe(true);
    expect(attemptFailureToReport(failed, new Date(NOW.getTime() + 86_400_000))).toBe(true);
    expect(attemptFailureToReport({ ...failed, finalOfDay: true, reasons: ['automation_not_paused'] }, NOW)).toBe(false);
    // Step 5: a condition that needs the owner is reported at once (not only after the final attempt).
    expect(attemptFailureToReport({ ...failed, reportNow: true }, NOW)).toBe(true);
    expect(attemptFailureToReport({ ...failed, outcome: 'imported', reportNow: true }, NOW)).toBe(false);
    expect(attemptFailureToReport({ ...failed, outcome: 'nothing_new' }, NOW)).toBe(false);
    expect(attemptFailureToReport({ ...a, finalOfDay: true }, NOW)).toBe(false);
  });
  it('overdue applies in auto mode only, from binding reconciliations on automated runs', async () => {
    await writeAutomationStatus(status({ mode: 'auto' }), { root });
    db.t.import_runs.push(
      { id: randomUUID(), user_id: U, broker: 'IBKR', origin: 'automated', status: 'nothing_new', portfolio_ids: [PISA, PTRD], reconciliation: { binding: { status: 'ok', reconciliationDate: '2026-03-25' } }, created_at: NOW.toISOString(), finished_at: NOW.toISOString() },
      { id: randomUUID(), user_id: U, broker: 'IBKR', origin: 'manual', status: 'complete', portfolio_ids: [PISA, PTRD], reconciliation: { binding: { status: 'ok', reconciliationDate: '2026-03-31' } }, created_at: NOW.toISOString() },
      { id: randomUUID(), user_id: U, broker: 'IBKR', origin: 'automated', status: 'failed', portfolio_ids: [PISA, PTRD], reconciliation: { binding: { status: 'ok', reconciliationDate: '2026-03-31' } }, created_at: NOW.toISOString() });
    expect((await lastBindingReconciliation(db.client(), U))!.reconciliationDate).toBe('2026-03-25');
    const o = await automationOverview(ctx()); // today 01-04-2026: 26, 27, 30, 31 March missed
    expect(o.automation!.overdue).toEqual({ overdue: true, missed: 4 });
    expect(o.exceptions).toEqual([{ kind: 'overdue', tone: 'attention', date: '2026-03-25' }]);
    await writeAutomationStatus(status({ mode: 'observe' }), { root });
    expect((await automationOverview(ctx())).exceptions).toEqual([]);
  });
});

// ---------------------------------------------------------------- check, pause and resume

describe('pause and resume: verified now, never on a stale result', () => {
  it('the live check passes on the current data and records its evidence', async () => {
    const before = db.snapshot();
    const c = await runCheck(ctx());
    expect(c.ok).toBe(true);
    if (!c.ok) return;
    expect(c.check).toMatchObject({ passed: true, reconciliationDate: D, reconciliationStatus: 'ok', newRows: 3, failures: [] });
    expect(c.check.dataFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(db.snapshot()).toBe(before); // read-only
  });
  it('without stored reports, or with a damaged report, nothing can be verified', async () => {
    await writeAutomationStatus(status({ reports: null }), { root });
    expect(await runCheck(ctx())).toMatchObject({ ok: false, code: 'no_reports' });
    await writeAutomationStatus(status(), { root });
    const files = await fs.readdir(root);
    const name = files.find((x) => x.startsWith(v2Sha))!;
    await fs.chmod(path.join(root, name), 0o600); await fs.appendFile(path.join(root, name), 'x'); await fs.chmod(path.join(root, name), 0o400);
    expect(await runCheck(ctx())).toMatchObject({ ok: false, code: 'report_unreadable' });
  });
  it('manual pause, then resume with a note after a passing check', async () => {
    const o = await automationOverview(ctx());
    const p = await pauseAutomation(ctx(), { note: 'checking something', expectedHeadId: o.automation!.headId });
    expect(p.ok).toBe(true);
    const paused = (await automationOverview(ctx())).automation!.paused!;
    expect(paused).toMatchObject({ actor: 'owner', reasonCode: 'manual', note: 'checking something' });
    expect(await resumeAutomation(ctx(), { pauseId: paused.id, note: '' })).toMatchObject({ ok: false, code: 'invalid', status: 400 });
    const r = await resumeAutomation(ctx(), { pauseId: paused.id, note: 'all fine' });
    expect(r.ok).toBe(true);
    const d = db.t.automation_decisions.at(-1)!;
    expect(d).toMatchObject({ kind: 'resume', actor: 'owner', reason_code: 'checked', note: 'all fine' });
    expect(d.details.check).toMatchObject({ reconciliationDate: D, reconciliationStatus: 'ok', reports: { v2Sha256: v2Sha, controlSha256: controlSha } });
    expect(d.details.check.dataFingerprint).toMatch(/^[0-9a-f]{64}$/);
  });
  it('a resume is refused when the current data does not reconcile, even if an earlier check passed (no stale result)', async () => {
    const p = await pauseAsJob();
    expect((await runCheck(ctx())).ok && (await runCheck(ctx()) as any).check.passed).toBe(true);
    db.t.transactions[0].cash_value = 167.45; // HoldingsHub changes after the earlier check
    const r = await resumeAutomation(ctx(), { pauseId: p, note: 'looked fine earlier' });
    expect(r).toMatchObject({ ok: false, code: 'check_failed', status: 422 });
    expect((await readPauseState(db.client(), U, 'IBKR')).paused!.id).toBe(p);
  });
  it('a resume of a pause other than the current one is refused', async () => {
    await pauseAsJob();
    expect(await resumeAutomation(ctx(), { pauseId: randomUUID(), note: 'n' })).toMatchObject({ ok: false, code: 'changed', status: 409 });
  });
  it('items needing approval: exactly those items must be approved; approval and resume are one decision; later checks use it', async () => {
    await useMaterialControl();
    const p = await pauseAsJob('new_reconciling_item');
    const c = await runCheck(ctx({ approved: CHANGED_FX }));
    if (!c.ok) throw new Error('check');
    expect(c.check.passed).toBe(false);
    expect(c.check.newItems).toHaveLength(1);
    const fp = c.check.newItems[0].fingerprint;
    expect(await resumeAutomation(ctx({ approved: CHANGED_FX }), { pauseId: p, note: 'n' })).toMatchObject({ ok: false, code: 'approval_mismatch' });
    expect(await resumeAutomation(ctx({ approved: CHANGED_FX }), { pauseId: p, note: 'n', approve: ['f'.repeat(64)] })).toMatchObject({ ok: false, code: 'approval_mismatch' });
    expect(await resumeAutomation(ctx({ approved: CHANGED_FX }), { pauseId: p, note: 'n', approve: [fp, 'f'.repeat(64)] })).toMatchObject({ ok: false, code: 'approval_mismatch' });
    const r = await resumeAutomation(ctx({ approved: CHANGED_FX }), { pauseId: p, note: 'IBKR FX quantity now equals cash', approve: [fp] });
    expect(r.ok).toBe(true);
    const d = db.t.automation_decisions.at(-1)!;
    expect(d).toMatchObject({ kind: 'resume', reason_code: 'approved_items' });
    expect(d.details.approvedItems).toEqual(c.check.newItems);
    const later = await runCheck(ctx({ approved: CHANGED_FX }));
    expect(later.ok && later.check.passed).toBe(true);
  });
  it('a sub-penny FX quantity change needs no approval: the check passes and nothing is listed (standard of 2026-12-23)', async () => {
    const c = await runCheck(ctx({ approved: { ...NO_ITEMS, fxQuantity: [{ ...CHANGED_FX.fxQuantity[0], discrepancy: '0.000001' }] } }));
    if (!c.ok) throw new Error('check');
    expect(c.check.passed).toBe(true);
    expect(c.check.newItems).toEqual([]);
  });
  it('approving is refused when there is nothing to approve', async () => {
    const p = await pauseAsJob();
    expect(await resumeAutomation(ctx(), { pauseId: p, note: 'n', approve: ['a'.repeat(64)] })).toMatchObject({ ok: false, code: 'nothing_to_approve' });
  });
  it('an approved item does not cover anything else: a further discrepancy still fails', async () => {
    await useMaterialControl();
    const p = await pauseAsJob('new_reconciling_item');
    const c = await runCheck(ctx({ approved: CHANGED_FX }));
    if (!c.ok) throw new Error('check');
    db.t.transactions[0].cash_value = 167.45;
    const r = await resumeAutomation(ctx({ approved: CHANGED_FX }), { pauseId: p, note: 'n', approve: [c.check.newItems[0].fingerprint] });
    expect(r).toMatchObject({ ok: false, code: 'check_failed' });
    expect(db.t.automation_decisions.filter((x) => x.kind === 'resume')).toEqual([]);
  });
});

// ---------------------------------------------------------------- held runs

/** Changes the first stored row's notes (a hand edit after the commit, as far as the read-back can tell). */
function editFirstRow() {
  let done = false;
  return (r: any) => { if (done) return r; done = true; return { ...r, notes: `${r.notes ?? ''} (edited)` }; };
}
const undoEdit = () => { for (const t of db.t.transactions) if (typeof t.notes === 'string' && t.notes.endsWith(' (edited)')) t.notes = t.notes.slice(0, -' (edited)'.length) || null; };

async function commitHeld(tamper: (r: any) => any) {
  const plan: any = await planIbkrReportReadOnly({ supabase: db.client(), userId: U, now: NOW, bytes: v2Report() });
  db.tamper = tamper;
  const out = await confirmIngest({ supabase: db.client(), userId: U, runId: randomUUID(), approvedFingerprint: plan.plan.fingerprint, origin: 'manual', broker: 'IBKR',
    coverage: { from: plan.period.from, to: plan.period.to, completeThrough: plan.period.to }, coverageSource: 'report_metadata',
    portfolioIds: plan.portfolios.map((x: any) => x.id), rows: plan.rows, report: { sha256: v2Sha, filename: 't', path: 'mem' }, now: () => NOW.getTime() });
  db.tamper = null;
  return out;
}

describe('held runs: the cause must be verified as corrected; a note alone never resolves', () => {
  it('a read-back hold stays unresolvable until the row matches the plan again, then resolves with its evidence', async () => {
    const held = await commitHeld(editFirstRow());
    expect(held.status).toBe('held');
    const v1 = await verifyHeldRun(ctx(), held.runId);
    expect(v1).toMatchObject({ ok: true, passed: false, reasonCode: 'readback_mismatch' });
    expect(await resolveHeldRun(ctx(), { runId: held.runId, note: 'looked at it' })).toMatchObject({ ok: false, code: 'not_verified', status: 422 });
    expect(db.run(held.runId)!.status).toBe('held');
    // The owner corrects the rows (here: restores them).
    undoEdit();
    const v2 = await verifyHeldRun(ctx(), held.runId);
    expect(v2).toMatchObject({ ok: true, passed: true });
    expect((v2 as any).items.map((i: any) => [i.name, i.passed])).toEqual([['readback', true], ['transfers', true], ['reconciliation', true]]);
    const r = await resolveHeldRun(ctx(), { runId: held.runId, note: 'restored the edited notes' });
    expect(r.ok).toBe(true);
    expect(db.run(held.runId)).toMatchObject({ status: 'resolved', resolution_note: 'restored the edited notes' });
    const d = db.t.automation_decisions.at(-1)!;
    expect(d).toMatchObject({ kind: 'resolve_held_run', run_id: held.runId, reason_code: 'readback_mismatch' });
    expect(d.details.verification.items.every((i: any) => i.passed)).toBe(true);
    // A resolved run no longer blocks the observe gate and no longer appears as held.
    expect((await automationOverview(ctx())).heldRuns).toEqual([]);
  });
  it('a read-back hold whose rows match but whose books do not reconcile is not resolvable', async () => {
    const held = await commitHeld(editFirstRow());
    expect(held.status).toBe('held');
    undoEdit();
    db.t.transactions[0].cash_value = 167.45; // an unrelated discrepancy in the same portfolios
    expect(await verifyHeldRun(ctx(), held.runId)).toMatchObject({ passed: false });
    expect(await resolveHeldRun(ctx(), { runId: held.runId, note: 'n' })).toMatchObject({ ok: false, code: 'not_verified' });
  });
  const heldRow = (over: Record<string, unknown>) => ({ id: randomUUID(), user_id: U, broker: 'IBKR', origin: 'manual', status: 'held', portfolio_ids: [PISA, PTRD],
    error_code: 'transfer_row_deleted', error_message: 'm', reconciliation: { expected: { rows: [] }, readback: { ok: true } }, transfer_transaction_ids: [randomUUID()], created_at: NOW.toISOString(), ...over });
  it('a deleted-transfer hold in the automation\'s portfolios is verified by the reconciliation, and says what will be imported again', async () => {
    const run = heldRow({}); db.t.import_runs.push(run);
    const v = await verifyHeldRun(ctx(), run.id);
    expect(v).toMatchObject({ ok: true, passed: true, rowsToImportAgain: 1 });
  });
  it('a deleted-transfer hold outside the automation\'s portfolios cannot be verified financially: refused', async () => {
    await writeAutomationStatus(status({ scope: { portfolios: [{ id: PISA, importName: 'IBKR ISA STK' }] } }), { root });
    const run = heldRow({}); db.t.import_runs.push(run);
    const v = await verifyHeldRun(ctx(), run.id) as any;
    expect(v.passed).toBe(false);
    expect(v.items.find((i: any) => i.name === 'reconciliation')).toMatchObject({ passed: false });
  });
  it('a hold for another reason, or without recorded expected rows, cannot be resolved here', async () => {
    const odd = heldRow({ error_code: 'something_else' }); db.t.import_runs.push(odd);
    expect(await verifyHeldRun(ctx(), odd.id)).toMatchObject({ passed: false, items: [expect.objectContaining({ name: 'run_state', passed: false })] });
    const noExp = heldRow({ error_code: 'readback_mismatch', reconciliation: {}, transfer_transaction_ids: [] }); db.t.import_runs.push(noExp);
    expect(await verifyHeldRun(ctx(), noExp.id)).toMatchObject({ passed: false });
  });
  it('another user\'s held run does not exist for you', async () => {
    const run = heldRow({}); db.t.import_runs.push(run);
    expect(await verifyHeldRun(ctx({ userId: OTHER }), run.id)).toMatchObject({ ok: false, code: 'not_found' });
    expect(await resolveHeldRun(ctx({ userId: OTHER }), { runId: run.id, note: 'n' })).toMatchObject({ ok: false, code: 'not_found' });
    expect(await resolveHeldRun(ctx(), { runId: run.id, note: '' })).toMatchObject({ ok: false, code: 'invalid' });
  });
});

describe('status record', () => {
  it('round-trips and refuses invalid content', async () => {
    expect(await readAutomationStatus({ root })).toEqual(status());
    await expect(writeAutomationStatus({ ...status(), ownerUserId: 'nope' } as AutomationStatus, { root })).rejects.toThrow(/Invalid/);
    // Step 5: auto mode and the optional "report now" flag round-trip; a non-boolean flag is refused.
    const auto = status({ mode: 'auto', lastAttempt: { ...status().lastAttempt, outcome: 'stopped', reasons: ['recovery_failed'], reportNow: true } });
    await writeAutomationStatus(auto, { root });
    expect(await readAutomationStatus({ root })).toEqual(auto);
    await expect(writeAutomationStatus(status({ lastAttempt: { ...status().lastAttempt, reportNow: 'yes' as unknown as boolean } }), { root })).rejects.toThrow();
    await expect(writeAutomationStatus(status({ reports: { v2Sha256: 'a'.repeat(64), controlSha256: controlSha, receivedAtUtc: NOW.toISOString() } }), { root })).rejects.toThrow();
  });
});
