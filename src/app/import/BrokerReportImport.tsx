'use client';

// Broker report import on the import page (broker ingestion step 2, batch 2d).
//
// Shown when an original broker report type is chosen (today: IBKR Flex). It
// calls the existing /api/import-broker route, which does every check; this
// component only collects the user's statements (requested period, "no
// activity" and stated-coverage confirmations) and presents the server's
// answer. A confirm whose outcome is not known is remembered in the browser
// with its run id, so it can only be repeated with that same run id, and no
// new confirm is possible until it is resolved.

import { useEffect, useState } from 'react';
import type { IbkrPreview } from '../../lib/ingest/ibkrImport';
import {
  THEME_BLUE_TEXT,
  THEME_BLUE_DISABLED,
  THEME_BLUE_ACTIVE,
  THEME_BLUE_CHECKED,
} from '../../lib/uiColors';
import {
  type BrokerFormat,
  type ReplyBody,
  type ConfirmReply,
  type OutcomeView,
  type PendingRun,
  OUTCOME_GROUPS,
  NOT_ASSESSED_GROUP,
  PENDING_RUN_STORAGE_KEY,
  invalidatePreview,
  planView,
  brokerFileProblem,
  confirmBody,
  confirmGate,
  describeConfirmOutcome,
  issueTitle,
  maskAccountNumbers,
  parsePendingRun,
  pendingFromPreview,
  reasonText,
  stopTitle,
} from '../../lib/ingest/brokerImportView';
import NewTickersPanel, { type ManualMeta } from './NewTickersPanel';

// ---------------------------------------------------------------- browser storage of an unresolved confirm

export function loadPendingRun(): PendingRun | null {
  try { return parsePendingRun(window.localStorage.getItem(PENDING_RUN_STORAGE_KEY)); } catch { return null; }
}
function savePendingRun(p: PendingRun): boolean {
  try { window.localStorage.setItem(PENDING_RUN_STORAGE_KEY, JSON.stringify(p)); return true; } catch { return false; }
}
function clearPendingRun() {
  try { window.localStorage.removeItem(PENDING_RUN_STORAGE_KEY); } catch { /* nothing stored */ }
}

async function post(url: string, body: BodyInit, json: boolean): Promise<ConfirmReply> {
  try {
    const res = await fetch(url, { method: 'POST', body, ...(json ? { headers: { 'Content-Type': 'application/json' } } : {}) });
    const text = await res.text().catch(() => '');
    let parsed: unknown = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
    return { httpStatus: res.status, body: parsed && typeof parsed === 'object' ? (parsed as ReplyBody) : null };
  } catch (err) {
    return { httpStatus: null, body: null, networkError: String(err) };
  }
}

// ---------------------------------------------------------------- styling (the page's own button states)

const disabledClasses = `${THEME_BLUE_DISABLED} px-4 py-2 rounded cursor-not-allowed`;
const normalClasses = `${THEME_BLUE_ACTIVE} px-4 py-2 rounded transition-transform active:translate-y-[1px] hover:brightness-95`;
const postPreviewClasses = `bg-background ${THEME_BLUE_CHECKED} border border-[var(--color-themeblue)] px-4 py-2 rounded hover:bg-[var(--color-themeblue-bg)] transition`;
const yellowBox = 'mt-4 p-3 bg-yellow-50 border border-yellow-200 rounded text-sm';
const redBox = 'mt-4 p-3 bg-red-50 border border-red-200 rounded text-sm';
const greenBox = 'mt-4 p-3 bg-green-50 border border-green-200 rounded text-sm';
const toneBox = (t: OutcomeView['tone']) => (t === 'success' ? greenBox : t === 'warning' ? yellowBox : redBox);

const ROW_LIST_LIMIT = 200;

// ---------------------------------------------------------------- preview details (pure; rendered in tests)

export function BrokerPreviewDetails({
  preview, noActivity, acceptStatedCoverage, busy, onToggleNoActivity, onToggleAcceptStated,
}: {
  preview: IbkrPreview;
  noActivity: string[];
  acceptStatedCoverage: boolean;
  busy: boolean;
  onToggleNoActivity: (portfolioId: string, checked: boolean) => void;
  onToggleAcceptStated: (checked: boolean) => void;
}) {
  const nameOf = new Map((preview.accounts ?? []).map((a) => [a.portfolioId, a.portfolio]));
  const plan = preview.plan;
  const view = plan ? planView(plan, nameOf) : null;
  const coverage = preview.coverage;

  // Accounts that may be confirmed as without activity: those the server
  // reported missing, and those already confirmed (so they can be unticked).
  const dormant = new Map<string, string>();
  for (const a of preview.stop?.code === 'account_missing' ? preview.stop.accounts ?? [] : []) dormant.set(a.portfolioId, a.portfolio);
  for (const o of coverage?.observedActivity ?? []) if (o.rows === 0) dormant.set(o.portfolioId, o.portfolio);
  const showStatedReliance = acceptStatedCoverage || (plan?.holds ?? []).some((h) => h.code === 'coverage_unverified');
  const issues = [...(plan?.hardStops ?? []).map((i) => ({ ...i, hard: true })), ...(plan?.holds ?? []).map((i) => ({ ...i, hard: false }))];

  return (
    <div className="mt-6">
      <h2 className="text-lg font-semibold mb-2">Preview Summary</h2>

      {preview.report.filename && (
        <div className="text-sm text-foreground/70 mb-2" style={{ wordBreak: 'break-all' }}>Report: {preview.report.filename}</div>
      )}

      {preview.stop && (
        <div className={redBox} data-testid="broker-stop">
          <div className="font-semibold mb-2">{stopTitle(preview.stop.code)}. Nothing from this report can be imported.</div>
          <div>{maskAccountNumbers(preview.stop.message)}</div>
          {preview.stop.rows && preview.stop.rows.length > 0 && (
            <ul className="mt-2 list-inside list-disc space-y-1">
              {preview.stop.rows.slice(0, 20).map((r, i) => (
                <li key={`${r.row}-${i}`}>{r.row}: {maskAccountNumbers(r.reason)}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {dormant.size > 0 && (
        <div className={yellowBox} data-testid="broker-dormant">
          <div className="font-semibold mb-2">Accounts without rows in this report</div>
          <div className="mb-2 text-foreground/80">
            Tick an account only if it had no activity at all in the requested period. This is recorded as your
            confirmation; it is not verified. Ticking previews the report again.
          </div>
          {[...dormant].map(([id, name]) => (
            <label key={id} className="flex items-center gap-2 font-medium">
              <input type="checkbox" disabled={busy} checked={noActivity.includes(id)}
                onChange={(e) => onToggleNoActivity(id, e.target.checked)} />
              {name} had no activity in this period
            </label>
          ))}
        </div>
      )}

      {coverage && (
        <div className="mt-4 text-sm" data-testid="broker-coverage">
          <h3 className="font-semibold mb-1">Coverage</h3>
          <ul className="list-disc list-inside space-y-1">
            <li>
              Requested period: {coverage.requested.from} to {coverage.requested.to}{' '}
              <span className="text-foreground/60">(stated by you, unverified)</span>
            </li>
            <li>
              Verification: <span className="font-medium">not verified</span>. If imported, coverage is recorded as stated
              by you through {coverage.acceptedThrough}. This does not establish verified coverage.
            </li>
            {coverage.reliesOnStatedCoverage && (
              <li>This import relies on earlier stated (unverified) periods, as you confirmed.</li>
            )}
          </ul>
          <div className="mt-2">
            Activity seen in the report <span className="text-foreground/60">(for information only; not evidence that the report is complete)</span>:
          </div>
          <ul className="list-disc list-inside space-y-1">
            {coverage.observedActivity.map((o) => (
              <li key={o.portfolioId}>
                {o.portfolio}:{' '}
                {o.rows > 0
                  ? `${o.rows} row${o.rows === 1 ? '' : 's'}, ${o.firstActivity} to ${o.lastActivity}`
                  : o.noActivity === 'user_confirmed' ? 'no rows (you confirmed no activity)' : 'no rows'}
              </li>
            ))}
          </ul>
        </div>
      )}

      {preview.controls && (
        <details className="mt-4 text-sm" data-testid="broker-controls">
          <summary className="cursor-pointer">
            Report checks passed: every report line accounted for ({preview.controls.dataLines} lines,{' '}
            {preview.controls.outputRows} rows); FX control passed.
          </summary>
          <ul className="list-disc list-inside space-y-1 mt-1">
            {preview.controls.accounts.map((a) => (
              <li key={a.portfolio}>
                {a.portfolio}: trades {a.trades.rows}, cash {a.cashTransactions.rows}, transfers {a.transfers.rows},
                {' '}corporate actions {a.corporateActions.actions}, FX events {a.forexPl.events} over {a.forexPl.days} day{a.forexPl.days === 1 ? '' : 's'}
              </li>
            ))}
          </ul>
        </details>
      )}

      {plan && view && (
        <ul className="list-disc list-inside text-sm space-y-1 mt-4" data-testid="broker-counts">
          {view.notAssessedRows.length > 0 && (
            <li>
              {NOT_ASSESSED_GROUP.label}: {view.notAssessedRows.length}{' '}
              <span className="text-foreground/60">({NOT_ASSESSED_GROUP.hint})</span>
            </li>
          )}
          {view.existingNotCompared > 0 && (
            <li>
              Existing transactions not compared: {view.existingNotCompared}{' '}
              <span className="text-foreground/60">(no baseline; not evidence that they are missing from the report)</span>
            </li>
          )}
          {OUTCOME_GROUPS.map((g) => (
            <li key={g.outcome}>
              {g.label}: {view.counts[g.outcome] ?? 0}{' '}
              <span className="text-foreground/60">({g.hint})</span>
            </li>
          ))}
          {view.existingReview.length > 0 && (
            <li>Existing transactions needing review: {view.existingReview.length}</li>
          )}
          {plan.acknowledgementsApplied > 0 && <li>Earlier acknowledgements applied: {plan.acknowledgementsApplied}</li>}
          {plan.acknowledgementsNotApplied > 0 && (
            <li>Earlier acknowledgements no longer applying (values changed): {plan.acknowledgementsNotApplied}</li>
          )}
        </ul>
      )}

      {issues.length > 0 && (
        <div className={issues.some((i) => i.hard) ? redBox : yellowBox} data-testid="broker-issues">
          <div className="font-semibold mb-2">
            {issues.some((i) => i.hard) ? 'This plan is blocked' : 'This plan is held'}. Nothing can be imported yet.
          </div>
          <ul className="list-inside list-disc space-y-1">
            {issues.map((i, k) => (
              <li key={`${i.code}-${k}`}>
                <span className="font-medium">{issueTitle(i.code)}</span>
                {i.portfolio_id ? ` (${nameOf.get(i.portfolio_id) ?? 'portfolio'})` : ''}: {maskAccountNumbers(i.detail)}
              </li>
            ))}
          </ul>
        </div>
      )}

      {showStatedReliance && (
        <div className={yellowBox} data-testid="broker-stated-reliance">
          <label className="flex items-center gap-2 font-medium">
            <input type="checkbox" disabled={busy} checked={acceptStatedCoverage}
              onChange={(e) => onToggleAcceptStated(e.target.checked)} />
            I rely on my earlier stated periods
          </label>
          <div className="mt-1 text-foreground/80">
            Verified coverage does not reach this report&apos;s start; only periods you stated earlier do. Ticking records
            that you rely on them (still unverified) and previews the report again.
          </div>
        </div>
      )}

      {view && view.notAssessedPortfolios.length > 0 && (
        <div className="mt-3 text-sm text-foreground/70" data-testid="broker-not-assessed">
          Without a baseline, report rows are not matched against HoldingsHub, so matches, duplicates and
          differences for{' '}
          {view.notAssessedPortfolios.map((id) => nameOf.get(id) ?? 'portfolio').join(', ')} have not been assessed.
        </div>
      )}

      {view && view.existingReview.length > 0 && (
        <div className={yellowBox}>
          <div className="font-semibold mb-2">Existing transactions needing review</div>
          <ul className="list-inside list-disc space-y-1">
            {view.existingReview.slice(0, ROW_LIST_LIMIT).map((e) => (
              <li key={e.ackKey}>{e.portfolio}: {reasonText(e.reason)}. {maskAccountNumbers(e.detail)}</li>
            ))}
          </ul>
        </div>
      )}

      {view && [
        { key: 'not_assessed', label: NOT_ASSESSED_GROUP.label, open: false, rows: view.notAssessedRows },
        ...OUTCOME_GROUPS.map((g) => ({ key: g.outcome, label: g.label, open: g.outcome === 'review' || g.outcome === 'rejected',
          rows: view.rows.filter((r) => r.outcome === g.outcome) })),
      ].map((g) => {
        const rows = g.rows;
        if (rows.length === 0) return null;
        return (
          <details key={g.key} className="mt-3 text-sm" open={g.open}>
            <summary className="cursor-pointer font-medium">{g.label} ({rows.length})</summary>
            <ul className="list-inside list-disc space-y-1 mt-1">
              {rows.slice(0, ROW_LIST_LIMIT).map((r, i) => (
                <li key={`${r.label}-${i}`}>
                  {r.date} — {r.portfolio} — {r.type} {r.ticker} <span className="text-foreground/60">({r.label})</span>
                  {r.reason && g.key !== 'not_assessed' ? `: ${reasonText(r.reason)}` : ''}
                  {r.differingFields && r.differingFields.length > 0 ? ` (differs in: ${r.differingFields.join(', ')})` : ''}
                </li>
              ))}
            </ul>
            {rows.length > ROW_LIST_LIMIT && (
              <div className="text-foreground/60 mt-1">Only the first {ROW_LIST_LIMIT} of {rows.length} are listed.</div>
            )}
          </details>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------- the panel

export default function BrokerReportImport({
  format, file, firstLine, onImported,
}: {
  format: BrokerFormat;
  file: File | null;
  /** The chosen file's first line; null while it is being read or when no file is chosen. */
  firstLine: string | null;
  /** Clears the chosen file after a completed import. */
  onImported: () => void;
}) {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [noActivity, setNoActivity] = useState<string[]>([]);
  const [acceptStatedCoverage, setAcceptStatedCoverage] = useState(false);
  const [preview, setPreview] = useState<IbkrPreview | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState<'preview' | 'assets' | 'confirm' | null>(null);
  const [confirmedTickers, setConfirmedTickers] = useState<Record<string, boolean>>({});
  const [manualMeta, setManualMeta] = useState<ManualMeta>({});
  const [pending, setPending] = useState<PendingRun | null>(null);
  const [outcome, setOutcome] = useState<OutcomeView | null>(null);
  const busy = submitting !== null;
  const route = (stage: string) => `/api/import-broker?broker=${encodeURIComponent(format.broker)}&stage=${stage}`;

  // An unresolved confirm from an earlier visit (e.g. the reply was lost).
  useEffect(() => { setPending(loadPendingRun()); }, []);

  /** The preview no longer applies: it and its status message go (see invalidatePreview). Never touches the unresolved-confirm record. */
  const invalidate = (cause: 'new_file' | 'file_cleared' | 'period_changed') => {
    const m = invalidatePreview({ preview, status, outcome }, cause);
    setPreview(m.preview);
    setStatus(m.status);
    setOutcome(m.outcome);
  };

  // A different file starts again: its own preview and its own confirmations.
  useEffect(() => {
    invalidate(file ? 'new_file' : 'file_cleared');
    setNoActivity([]);
    setAcceptStatedCoverage(false);
    setConfirmedTickers({});
    setManualMeta({});
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs on a file change only
  }, [file]);

  const fileProblem = brokerFileProblem(format, firstLine);
  const canPreview = Boolean(file) && firstLine !== null && !fileProblem && Boolean(from) && Boolean(to) && !busy;

  async function runPreview(conf: { noActivity: string[]; acceptStatedCoverage: boolean }) {
    if (!file || !from || !to) return;
    setSubmitting('preview');
    setStatus('Previewing...');
    setOutcome(null);
    setPreview(null);
    try {
      const form = new FormData();
      form.append('file', file);
      form.append('from', from);
      form.append('to', to);
      for (const id of conf.noActivity) form.append('noActivity', id);
      if (conf.acceptStatedCoverage) form.append('acceptStatedCoverage', 'true');
      const reply = await post(route('preview'), form, false);
      if (reply.networkError || !reply.httpStatus || reply.httpStatus >= 400 || !reply.body?.status) {
        const msg = reply.body?.message ?? reply.networkError ?? `HTTP ${reply.httpStatus}`;
        setStatus(`Preview failed: ${maskAccountNumbers(String(msg))}`);
        return;
      }
      const p = reply.body as unknown as IbkrPreview;
      setPreview(p);
      setStatus(
        p.status === 'ready' ? 'Preview complete. Review it, then confirm.'
        : p.status === 'needs_assets' ? 'Preview complete. New assets must be confirmed first.'
        : p.status === 'stopped' ? 'The report was refused.'
        : `Preview complete. The plan is ${p.status}.`,
      );
    } finally {
      setSubmitting(null);
    }
  }

  const handlePreview = () => runPreview({ noActivity, acceptStatedCoverage });

  // Each confirmation is part of the plan the user approves: changing one previews again.
  const toggleNoActivity = (id: string, checked: boolean) => {
    const next = checked ? [...new Set([...noActivity, id])] : noActivity.filter((x) => x !== id);
    setNoActivity(next);
    void runPreview({ noActivity: next, acceptStatedCoverage });
  };
  const toggleAcceptStated = (checked: boolean) => {
    setAcceptStatedCoverage(checked);
    void runPreview({ noActivity, acceptStatedCoverage: checked });
  };

  async function handleCreateAssets() {
    if (!preview || busy) return;
    const confirmed = Object.keys(confirmedTickers).filter((t) => confirmedTickers[t]);
    if (confirmed.length === 0) { setStatus('Tick the new tickers to confirm first.'); return; }
    // The CSV import's client-side safety net, unchanged: a ticker without a
    // looked-up currency needs one selected (the server is the authority).
    const manualTickerMetadata: Record<string, { currency: string; name?: string }> = {};
    for (const ticker of confirmed) {
      const info = preview.newTickers?.find((nt) => nt.ticker === ticker);
      if (!info?.needsManualCurrency) continue;
      const currency = (manualMeta[ticker]?.currency || '').trim().toUpperCase();
      if (!currency) { setStatus(`Select a currency for ${ticker} before creating it — automatic lookup could not find one.`); return; }
      manualTickerMetadata[ticker] = { currency, name: manualMeta[ticker]?.name?.trim() || undefined };
    }
    setSubmitting('assets');
    setStatus('Creating assets...');
    let created = false;
    try {
      const reply = await post(route('create_assets'), JSON.stringify({
        sha256: preview.report.sha256, from, to, noActivity, acceptStatedCoverage,
        confirmedTickers: confirmed, manualTickerMetadata,
      }), true);
      if (reply.body?.status === 'created') {
        created = true;
      } else {
        const tickers = reply.body?.tickers;
        const missing = Array.isArray(tickers) ? ` (${tickers.join(', ')})` : '';
        setStatus(`Assets not created: ${String(reply.body?.message ?? reply.networkError ?? `HTTP ${reply.httpStatus}`)}${missing}`);
      }
    } finally {
      setSubmitting(null);
    }
    if (created) {
      setConfirmedTickers({});
      setManualMeta({});
      await runPreview({ noActivity, acceptStatedCoverage });
    }
  }

  /** Sends (or repeats) the confirm of one run id and acts only on what the server reports. */
  async function sendConfirm(run: PendingRun) {
    const attempt: PendingRun = { ...run, attempts: run.attempts + 1 };
    const stored = savePendingRun(attempt);
    setPending(attempt);
    setSubmitting('confirm');
    setOutcome(null);
    setStatus(stored ? 'Importing...' : 'Importing... (this browser could not store the run id: do not close or reload this page until the result is shown)');
    try {
      const reply = await post(route('confirm'), JSON.stringify(confirmBody(attempt)), true);
      const view = describeConfirmOutcome(reply, attempt.attempts);
      setOutcome(view);
      setStatus(null);
      if (view.resolved) {
        clearPendingRun();
        setPending(null);
        // A run id is used once: any further import needs a new preview.
        setPreview(null);
        if (reply.body?.status === 'complete' || reply.body?.status === 'nothing_new') onImported();
      } else {
        const next = { ...attempt, lastStatus: typeof reply.body?.status === 'string' ? reply.body.status : null };
        savePendingRun(next);
        setPending(next);
      }
    } finally {
      setSubmitting(null);
    }
  }

  async function handleConfirm() {
    if (!preview || busy || pending) return;
    if (!confirmGate(preview, { busy, pending }).enabled) return;
    const run = pendingFromPreview(format.broker, preview, { from, to }, { noActivity, acceptStatedCoverage }, new Date().toISOString());
    if (run) await sendConfirm(run);
  }

  const gate = confirmGate(preview, { busy, pending });

  return (
    <div>
      {pending && (
        <div className={yellowBox} data-testid="broker-pending">
          <div className="font-semibold mb-2">An earlier {format.brokerName} import has not finished</div>
          <div>
            Report {pending.filename ?? '(unnamed)'}, period {pending.from} to {pending.to}, confirmed{' '}
            {new Date(pending.startedAt).toLocaleString('en-GB')}. Last known result:{' '}
            {pending.lastStatus ?? 'no reply received'}.
          </div>
          <div className="mt-1 text-foreground/80">
            No new import can be confirmed until its result is known. Checking repeats the same confirmation with the
            same run id, so nothing can be imported twice.
          </div>
          <div className="mt-2 flex items-center gap-3">
            <button type="button" onClick={() => void sendConfirm(pending)} disabled={busy}
              className={busy ? disabledClasses : normalClasses}>
              {submitting === 'confirm' ? 'Checking…' : outcome?.retryLabel ?? 'Check result'}
            </button>
            <button type="button" disabled={busy}
              className="text-sm text-foreground/60 hover:text-foreground px-2 py-1"
              onClick={() => {
                if (window.confirm('Stop tracking this import on this page? Its result is still unknown. Only do this if you have checked it another way.')) {
                  clearPendingRun();
                  setPending(null);
                  setOutcome(null);
                }
              }}>
              Stop tracking
            </button>
          </div>
        </div>
      )}

      {fileProblem && <div className={yellowBox} data-testid="broker-file-problem">{fileProblem}</div>}

      <div className="mb-4 mt-4">
        <div className="text-sm font-medium mb-1">{format.periodLabel}</div>
        <div className="flex items-end gap-3 flex-wrap">
          <label className="text-sm text-foreground/60">
            <span className="block mb-1">From</span>
            <input type="date" className="border p-2 rounded bg-background text-foreground" value={from} disabled={busy}
              onChange={(e) => { setFrom(e.target.value); invalidate('period_changed'); }} />
          </label>
          <label className="text-sm text-foreground/60">
            <span className="block mb-1">To</span>
            <input type="date" className="border p-2 rounded bg-background text-foreground" value={to} disabled={busy}
              onChange={(e) => { setTo(e.target.value); invalidate('period_changed'); }} />
          </label>
        </div>
        <div className="mt-1 text-xs text-foreground/60">
          As requested from {format.brokerName}. Recorded as stated by you; it is not verified.
        </div>
      </div>

      <div className="space-x-2">
        <button onClick={handlePreview} disabled={!canPreview}
          className={!canPreview ? disabledClasses : preview ? postPreviewClasses : normalClasses}>
          {submitting === 'preview' ? 'Previewing…' : 'Preview Import'}
        </button>

        {preview?.status === 'needs_assets' && (
          <button onClick={() => void handleCreateAssets()} disabled={busy} className={busy ? disabledClasses : normalClasses}>
            {submitting === 'assets' ? 'Creating…' : 'Create confirmed assets'}
          </button>
        )}

        {preview && preview.status !== 'stopped' && preview.status !== 'needs_assets' && (
          <button onClick={() => void handleConfirm()} disabled={!gate.enabled}
            className={gate.enabled ? normalClasses : disabledClasses}>
            {submitting === 'confirm' ? 'Importing…' : 'Confirm & Import'}
          </button>
        )}
      </div>

      {gate.reason && <p className="mt-2 text-sm text-foreground/70" data-testid="broker-gate">{gate.reason}</p>}
      {status && <p className={`mt-4 text-sm ${THEME_BLUE_TEXT}`}>{status}</p>}

      {outcome && (
        <div className={toneBox(outcome.tone)} data-testid="broker-outcome">
          <div className="font-semibold mb-2">{outcome.title}</div>
          {outcome.lines.map((l, i) => <div key={i}>{l}</div>)}
        </div>
      )}

      {preview && (
        <BrokerPreviewDetails preview={preview} noActivity={noActivity} acceptStatedCoverage={acceptStatedCoverage} busy={busy}
          onToggleNoActivity={toggleNoActivity} onToggleAcceptStated={toggleAcceptStated} />
      )}

      {preview?.status === 'needs_assets' && preview.newTickers && preview.newTickers.length > 0 && (
        <>
          <NewTickersPanel newTickers={preview.newTickers} confirmedTickers={confirmedTickers}
            setConfirmedTickers={setConfirmedTickers} manualMeta={manualMeta} setManualMeta={setManualMeta} />
          <div className="mt-2 text-sm text-foreground/70">
            Select Create confirmed assets, and the report is previewed again. Only tickers this report needs can be created.
          </div>
        </>
      )}
      {preview?.omittedNewTickers && preview.omittedNewTickers.length > 0 && (
        <div className={yellowBox}>
          {preview.omittedNewTickers.length} more new ticker{preview.omittedNewTickers.length > 1 ? 's' : ''} not yet checked:{' '}
          {preview.omittedNewTickers.join(', ')}. Create the ones shown first; the next preview lists the rest.
        </div>
      )}
    </div>
  );
}
