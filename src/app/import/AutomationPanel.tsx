'use client';

// IBKR automatic import status, manual Pause/Resume and held-run resolution
// (broker ingestion step 4, Step 4). Shown only to the owner of the
// automation (the server returns nothing for anyone else) and, for held runs,
// to the user whose run it is. Every decision is re-verified by the server:
// this panel only collects the owner's choice and note.

import { useCallback, useEffect, useState } from 'react';
import { Bot, FileSearch, Pause, Play, RefreshCw, ShieldCheck } from 'lucide-react';
import type { Overview, CheckResult, HeldRunVerification } from '../../lib/ingest/ibkrAutomationControl';
import { Card, Disclosure, DetailLine, ExceptionCard, StatusTag, buttonClass } from '../../components/ui/status';
import { formatDate, formatDateTime } from '../../lib/ui/dates';
import { approvalItemText, gateLabel, outcomeTag, reasonPhrase } from '../../lib/ingest/automationView';

const API = '/api/import-automation';

// The route's JSON replies (shapes in src/app/api/import-automation/route.ts).
type Reply = { message?: string; check?: CheckResult; verification?: HeldRunVerification & { ok?: true } };

async function post(body: Record<string, unknown>): Promise<{ status: number; body: Reply | null }> {
  const res = await fetch(API, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  let parsed: Reply | null = null;
  try { parsed = await res.json(); } catch { parsed = null; }
  return { status: res.status, body: parsed };
}

function NoteField({ value, onChange, label, disabled, required }: { value: string; onChange: (v: string) => void; label: string; disabled: boolean; required: boolean }) {
  return (
    <label className="block text-sm">
      <span className="mb-1 block text-foreground/70">{label}{required ? '' : ' (optional)'}</span>
      <textarea className="w-full rounded border border-Tdivider bg-background p-2 text-sm" rows={2} maxLength={1000}
        value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}

/** The live check's result: passed, or what failed, plus items that need approval (tick boxes). */
export function CheckView({ check, approve, onToggle, disabled }: {
  check: CheckResult; approve: Set<string>; onToggle: (fp: string, on: boolean) => void; disabled: boolean;
}) {
  return (
    <div className="space-y-2 text-sm" data-testid="automation-check">
      <div className="flex flex-wrap items-center gap-2">
        {check.passed
          ? <StatusTag tone="ok">Check passed</StatusTag>
          : check.newItems.length > 0 && check.failures.every((f) => f.name === 'projected_reconciliation')
            ? <StatusTag tone="attention">Needs approval</StatusTag>
            : <StatusTag tone="blocked">Check failed</StatusTag>}
        <span className="text-foreground/70">
          {check.reconciliationDate ? `As at ${formatDate(check.reconciliationDate)}` : 'No reconciliation date'} · checked {formatDateTime(check.checkedAtUtc)}
        </span>
      </div>
      {check.newItems.length > 0 && (
        <div className="space-y-1">
          <div className="font-medium">Approve exactly these items to resume:</div>
          {check.newItems.map((it) => (
            <label key={it.fingerprint} className="flex items-start gap-2">
              <input type="checkbox" className="mt-1" disabled={disabled} checked={approve.has(it.fingerprint)} onChange={(e) => onToggle(it.fingerprint, e.target.checked)} />
              <span>{approvalItemText(it)}</span>
            </label>
          ))}
          <div className="text-xs text-foreground/60">An approval covers only that exact item. Every later import must still pass every check.</div>
        </div>
      )}
      {check.failures.length > 0 && !(check.newItems.length > 0 && check.failures.every((f) => f.name === 'projected_reconciliation')) && (
        <ul className="space-y-1">
          {check.failures.map((f) => <li key={f.name}><span className="font-medium">{gateLabel(f.name)}:</span> {f.detail}</li>)}
        </ul>
      )}
      <Disclosure summary="Check details">
        {check.gates.map((g) => <DetailLine key={g.name} label={gateLabel(g.name)}>{g.result} · {g.detail}</DetailLine>)}
        <DetailLine label="Rows the latest report would add">{check.newRows}</DetailLine>
        <DetailLine label="Reports received">{formatDateTime(check.reports.receivedAtUtc)}</DetailLine>
      </Disclosure>
    </div>
  );
}

function HeldRunCard({ run, onDone }: { run: Overview['heldRuns'][number]; onDone: () => void }) {
  const [verification, setVerification] = useState<HeldRunVerification | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const check = async () => {
    setBusy(true); setMessage(null);
    try {
      const r = await post({ action: 'check_held_run', runId: run.id });
      if (r.status === 200 && r.body?.verification) setVerification(r.body.verification);
      else setMessage(r.body?.message ?? 'The check could not be run.');
    } finally { setBusy(false); }
  };
  const resolve = async () => {
    setBusy(true); setMessage(null);
    try {
      const r = await post({ action: 'resolve_held_run', runId: run.id, note });
      if (r.status === 200) { onDone(); return; }
      if (r.body?.verification) setVerification({ ...r.body.verification, ok: true } as HeldRunVerification);
      setMessage(r.body?.message ?? 'The run could not be resolved.');
    } finally { setBusy(false); }
  };
  const passed = verification?.ok === true && verification.passed;
  const canResolve = passed && note.trim().length > 0 && !busy;

  return (
    <ExceptionCard tone="blocked" testId="held-run" title={`Import held: ${reasonPhrase(run.reasonCode)}`}
      actions={(
        <>
          <button type="button" className={buttonClass('secondary', busy)} disabled={busy} onClick={() => void check()}>
            <ShieldCheck aria-hidden className="h-4 w-4" />{busy ? 'Checking…' : 'Check now'}
          </button>
          <button type="button" className={buttonClass('primary', !canResolve)} disabled={!canResolve} onClick={() => void resolve()} data-testid="held-run-resolve">
            Mark resolved
          </button>
        </>
      )}>
      <div>{run.portfolios.join(', ')} · {formatDateTime(run.createdAt)} · {run.origin === 'automated' ? 'automatic import' : 'manual import'}</div>
      <div className="text-foreground/70">Correct the cause, then Check now. It can be resolved only once the check passes.</div>
      {verification?.ok === true && (
        <div className="space-y-1" data-testid="held-run-verification">
          {verification.items.map((i) => (
            <div key={i.name} className="flex items-start gap-2">
              <StatusTag tone={i.passed ? 'ok' : 'blocked'}>{i.passed ? 'OK' : 'Not yet'}</StatusTag>
              <span>{i.detail}</span>
            </div>
          ))}
          {passed && verification.rowsToImportAgain > 0 && (
            <div className="text-foreground/70">{verification.rowsToImportAgain} row{verification.rowsToImportAgain === 1 ? '' : 's'} will be imported again by the next import (it still has to pass every check).</div>
          )}
        </div>
      )}
      {passed && <NoteField label="What was corrected" value={note} onChange={setNote} disabled={busy} required />}
      {message && <div className="text-tred">{message}</div>}
      <Disclosure summary="Technical details">
        {run.message && <DetailLine label="Recorded message">{run.message}</DetailLine>}
        {run.details.readbackProblems.slice(0, 20).map((p, i) => <div key={i} className="text-xs break-all">{p}</div>)}
        {run.details.transfersDeleted > 0 && <DetailLine label="Transfer rows deleted">{run.details.transfersDeleted}</DetailLine>}
        <DetailLine label="Run id"><span className="font-mono text-xs">{run.id}</span></DetailLine>
      </Disclosure>
    </ExceptionCard>
  );
}

/** The automation card itself (pure rendering from the overview; tested without a browser). */
export function AutomationCard({ automation, onChanged, onPreviewLatest }: {
  automation: NonNullable<Overview['automation']>; onChanged: () => void;
  /** Shows the latest retrieved report's preview on this page (owner only, like this card). */
  onPreviewLatest?: () => void;
}) {
  const [mode, setMode] = useState<'idle' | 'pausing' | 'resuming'>('idle');
  const [note, setNote] = useState('');
  const [check, setCheck] = useState<CheckResult | null>(null);
  const [approve, setApprove] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const a = automation;
  const tag = outcomeTag(a.lastAttempt.outcome);

  const reset = () => { setMode('idle'); setNote(''); setCheck(null); setApprove(new Set()); setMessage(null); };
  const runCheck = async () => {
    setBusy(true); setMessage(null);
    try {
      const r = await post({ action: 'check' });
      if (r.status === 200 && r.body?.check) { setCheck(r.body.check); setApprove(new Set()); } else setMessage(r.body?.message ?? 'The check could not be run.');
    } finally { setBusy(false); }
  };
  const pause = async () => {
    setBusy(true); setMessage(null);
    try {
      const r = await post({ action: 'pause', note: note.trim() || undefined, expectedHeadId: a.headId });
      if (r.status === 200) { reset(); onChanged(); } else setMessage(r.body?.message ?? 'The automation could not be paused.');
    } finally { setBusy(false); }
  };
  const resume = async () => {
    if (!a.paused) return;
    setBusy(true); setMessage(null);
    try {
      const r = await post({ action: 'resume', pauseId: a.paused.id, note, approve: approve.size > 0 ? [...approve] : undefined });
      if (r.status === 200) { reset(); onChanged(); return; }
      if (r.body?.check) setCheck(r.body.check);
      setMessage(r.body?.message ?? 'The automation could not be resumed.');
    } finally { setBusy(false); }
  };
  const allApproved = !!check && check.newItems.length > 0 && check.newItems.every((i) => approve.has(i.fingerprint));
  const canResume = !busy && note.trim().length > 0 && !!check && (check.passed || allApproved);

  return (
    <Card title="IBKR automatic import" icon={Bot} testId="automation-card"
      aside={a.paused ? <StatusTag tone="attention" icon={Pause}>Paused</StatusTag>
        : a.mode === 'observe' ? <StatusTag tone="neutral">Observe only</StatusTag> : <StatusTag tone="ok">Active</StatusTag>}>
      <div data-testid="automation-last-reconciled">
        <div className="text-xs text-foreground/60">Last reconciled</div>
        <div className="text-lg font-semibold">{a.lastReconciled ? formatDate(a.lastReconciled.reconciliationDate) : 'Automatic reconciliation pending'}</div>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-1.5 text-sm">
        {a.lastProjectionPassed && <StatusTag tone="ok" testId="automation-projection">Pre-import checks passed {formatDate(a.lastProjectionPassed.reconciliationDate)}</StatusTag>}
        <StatusTag tone={tag.tone} testId="automation-last-checked">{tag.label}</StatusTag>
        <span className="text-xs text-foreground/60">Last checked {formatDateTime(a.lastAttempt.finishedAtUtc)}</span>
      </div>

      {a.overdue.overdue && (
        <div className="mt-3"><ExceptionCard tone="attention" testId="automation-overdue" title={`Not reconciled for ${a.overdue.missed} business days`}>Weekends and UK/US market holidays are not counted.</ExceptionCard></div>
      )}

      {a.paused && (
        <div className="mt-3">
          <ExceptionCard tone="attention" testId="automation-paused" title={`Paused: ${reasonPhrase(a.paused.reasonCode)}`}>
            <div>{a.paused.actor === 'owner' ? 'By you' : 'Automatically'} · {formatDateTime(a.paused.at)}</div>
            {a.paused.note && <div className="text-foreground/70">Note: {a.paused.note}</div>}
          </ExceptionCard>
        </div>
      )}

      {mode === 'idle' && (
        <div className="mt-3 flex flex-col gap-2 sm:flex-row">
          {a.paused
            ? <button type="button" className={buttonClass('primary', busy)} disabled={busy} onClick={() => { setMode('resuming'); void runCheck(); }} data-testid="automation-resume-start">
                <Play aria-hidden className="h-4 w-4" />Resume…
              </button>
            : <button type="button" className={buttonClass('secondary', busy)} disabled={busy} onClick={() => setMode('pausing')} data-testid="automation-pause-start">
                <Pause aria-hidden className="h-4 w-4" />Pause…
              </button>}
          {onPreviewLatest && (
            <button type="button" className={buttonClass('secondary', busy)} disabled={busy} onClick={onPreviewLatest} data-testid="automation-preview-latest">
              <FileSearch aria-hidden className="h-4 w-4" />Preview latest report
            </button>
          )}
          <button type="button" className={buttonClass('quiet', busy)} disabled={busy} onClick={() => void runCheck()}>
            <RefreshCw aria-hidden className="h-4 w-4" />Check now
          </button>
        </div>
      )}

      {mode === 'pausing' && (
        <div className="mt-3 space-y-2">
          <NoteField label="Reason" value={note} onChange={setNote} disabled={busy} required={false} />
          <div className="flex flex-col gap-2 sm:flex-row">
            <button type="button" className={buttonClass('primary', busy)} disabled={busy} onClick={() => void pause()} data-testid="automation-pause">Pause automatic import</button>
            <button type="button" className={buttonClass('quiet', busy)} disabled={busy} onClick={reset}>Cancel</button>
          </div>
        </div>
      )}

      {mode === 'resuming' && (
        <div className="mt-3 space-y-2">
          {busy && !check && <div className="text-sm text-foreground/70">Checking the current data against the latest IBKR reports…</div>}
          {check && (
            <CheckView check={check} approve={approve} disabled={busy}
              onToggle={(fp, on) => setApprove((s) => { const n = new Set(s); if (on) n.add(fp); else n.delete(fp); return n; })} />
          )}
          <NoteField label="Note" value={note} onChange={setNote} disabled={busy} required />
          <div className="text-xs text-foreground/60">Resume re-checks the current data first.</div>
          <div className="flex flex-col gap-2 sm:flex-row">
            <button type="button" className={buttonClass('primary', !canResume)} disabled={!canResume} onClick={() => void resume()} data-testid="automation-resume">
              {check && check.newItems.length > 0 ? 'Approve and resume' : 'Resume'}
            </button>
            <button type="button" className={buttonClass('quiet', busy)} disabled={busy} onClick={() => void runCheck()}>Check again</button>
            <button type="button" className={buttonClass('quiet', busy)} disabled={busy} onClick={reset}>Cancel</button>
          </div>
        </div>
      )}

      {mode === 'idle' && check && (
        <div className="mt-3"><CheckView check={check} approve={approve} disabled onToggle={() => {}} /></div>
      )}
      {message && <div className="mt-2 text-sm text-tred" role="alert">{message}</div>}

      <div className="mt-3">
        <Disclosure summary="Details" testId="automation-details">
          <DetailLine label="Portfolios">{a.portfolios.join(', ')}</DetailLine>
          {a.lastAttempt.reconciliationDate && <DetailLine label="Last checked as at">{formatDate(a.lastAttempt.reconciliationDate)}</DetailLine>}
          {a.lastAttempt.reasons.length > 0 && <DetailLine label="Reasons">{a.lastAttempt.reasons.map(reasonPhrase).join('; ')}</DetailLine>}
          {a.lastReconciled && <DetailLine label="Reconciled at">{formatDateTime(a.lastReconciled.atUtc)}</DetailLine>}
          {a.reportsReceivedAtUtc && <DetailLine label="Latest reports received">{formatDateTime(a.reportsReceivedAtUtc)}</DetailLine>}
        </Disclosure>
      </div>
    </Card>
  );
}

export default function AutomationPanel({ onPreviewLatest }: { onPreviewLatest?: () => void }) {
  const [overview, setOverview] = useState<Overview | null>(null);
  const load = useCallback(async () => {
    try {
      const res = await fetch(API, { cache: 'no-store' });
      if (!res.ok) { setOverview(null); return; }
      setOverview(await res.json());
    } catch { setOverview(null); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  if (!overview || (!overview.automation && overview.heldRuns.length === 0)) return null;
  return (
    <div className="space-y-3" data-testid="automation-panel">
      {overview.heldRuns.map((r) => <HeldRunCard key={r.id} run={r} onDone={() => void load()} />)}
      {overview.automation && <AutomationCard automation={overview.automation} onChanged={() => void load()} onPreviewLatest={onPreviewLatest} />}
    </div>
  );
}
