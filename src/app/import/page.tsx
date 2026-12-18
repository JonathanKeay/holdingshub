'use client';

import { useState, useRef, useEffect } from 'react';
import { FileUp, FileText, Paperclip, Upload } from 'lucide-react';
import { ActionBar, Card, CountChip, Disclosure, ExceptionCard, StatusTag, buttonClass } from '../../components/ui/status';
import AutomationPanel from './AutomationPanel';
import NewTickersPanel from './NewTickersPanel';
import BrokerReportImport, { loadPendingRun } from './BrokerReportImport';
import {
  REPORT_FORMATS,
  DEFAULT_FORMAT_ID,
  formatById,
  firstLineOf,
  csvAdvisory,
} from '../../lib/ingest/brokerImportView';

/** Enough of a file to read its first line (for recognising original broker reports). */
const FIRST_LINE_BYTES = 64 * 1024;

export default function ImportPage() {
  const [file, setFile] = useState<File | null>(null);
  // Batch 2d: the report type. The HoldingsHub CSV is the default and is
  // handled exactly as before; an original broker report goes to the broker panel.
  const [formatId, setFormatId] = useState<string>(DEFAULT_FORMAT_ID);
  const format = formatById(formatId);
  // The chosen file's first line (null while reading or with no file).
  const [firstLine, setFirstLine] = useState<string | null>(null);
  // An unresolved broker import, mentioned while the CSV type is shown.
  const [brokerPending, setBrokerPending] = useState(false);
  const [preview, setPreview] = useState<PreviewResponse | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  // Which async action (if any) is currently in flight. A single piece of
  // state drives both buttons' disabled state (isSubmitting below) and their
  // loading label, so Preview Import and Confirm & Import can't be told
  // apart from two separately-drifting booleans.
  const [submittingAction, setSubmittingAction] = useState<'preview' | 'confirm' | null>(null);
  const isSubmitting = submittingAction !== null;
  const [confirmedTickers, setConfirmedTickers] = useState<Record<string, boolean>>({});
  // Manual metadata entered by the user for tickers whose automatic lookup
  // didn't return a currency (see preview.newTickers[].needsManualCurrency).
  const [manualMeta, setManualMeta] = useState<Record<string, { currency: string; name: string }>>({});
  const [unresolvedTickerRows, setUnresolvedTickerRows] = useState<UnresolvedTickerRow[] | null>(null);
  // Batch 5: the user's "I have reviewed N warnings" tick for this preview.
  const [warningsAcknowledged, setWarningsAcknowledged] = useState(false);
  // Step 4: "Preview latest report" on the automatic-import card (handled once per id by the IBKR panel).
  const [latestRequest, setLatestRequest] = useState<number | null>(null);
  const latestCounter = useRef(0); // ids only increase, so a cleared request is never re-run on remount
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    setFirstLine(null);
    if (!file) return;
    file.slice(0, FIRST_LINE_BYTES).text()
      .then((t) => { if (!cancelled) setFirstLine(firstLineOf(t)); })
      .catch(() => { if (!cancelled) setFirstLine(''); });
    return () => { cancelled = true; };
  }, [file]);

  useEffect(() => { setBrokerPending(loadPendingRun() !== null); }, [formatId]);

  const clearFile = () => {
    setFile(null);
    setPreview(null);
    setWarningsAcknowledged(false);
    if (inputRef?.current) inputRef.current.value = '';
  };

  type PreviewResponse = {
    message: string;
    validCount: number;
    invalidCount: number;
    newTickers: {
      ticker: string;
      name?: string | null;
      currency?: string | null;
      price_multiplier?: number;
      // Automatic lookup didn't return a currency — this ticker is
      // genuinely new and needs manual currency entry before it can be
      // confirmed for import.
      needsManualCurrency?: boolean;
    }[];
    // Ticker symbols beyond the lookup cap — not checked against Yahoo,
    // shown so a 21st+ new ticker is never a silent surprise.
    omittedNewTickers?: string[];
    errors?: { row: number; issues: { message?: string; path?: (string|number)[] }[] }[];
    // Batch 5: possible duplicates (nothing is excluded; confirm needs the
    // tick when there are any) and the fingerprint confirm must send back.
    warnings?: { row: number; kind: string; portfolio: string; message: string }[];
    warningInfo?: { kind: string; rows: number[] }[];
    warningFingerprint?: string;
  };

  type UnresolvedTickerRow = {
    row: number;
    ticker: string;
    date: string;
    portfolio: string;
    reason: string;
  };

  const handlePreview = async () => {
    if (!file || isSubmitting) return;
    setSubmittingAction('preview');
    setStatus('Previewing...');
    setUnresolvedTickerRows(null);
    setManualMeta({});
    setWarningsAcknowledged(false);
    try {
      const form = new FormData();
      form.append('file', file);

      const res = await fetch('/api/import-transactions?stage=preview', { method: 'POST', body: form });

      // Robust JSON parsing: some server errors can return empty / non-JSON bodies.
      const text = await res.text().catch(() => '');
      let result: any = null;
      try {
        result = text ? JSON.parse(text) : null;
      } catch {
        result = { message: 'Invalid JSON response from server', raw: text };
      }

      if (!res.ok) {
        setPreview(null);
        const errMsg = result?.message ?? `HTTP ${res.status}`;
        const debug = result?.debug ? `\n${JSON.stringify(result.debug)}` : '';
        setStatus(`Preview failed: ${errMsg}${debug}`);
        return;
      }

      setPreview(result);
      setStatus(result?.message ?? 'Preview complete');
    } catch (err: any) {
      setPreview(null);
      setStatus(`Preview error: ${String(err)}`);
    } finally {
      setSubmittingAction(null);
    }
  };

  async function handleConfirm() {
    if (!file || isSubmitting) return;

    const confirmed = Object.keys(confirmedTickers).filter((t) => confirmedTickers[t]);

    // Client-side safety net (the server is the authority): a genuinely new
    // ticker whose automatic lookup found no currency must have a manually
    // selected currency before we even try to submit it.
    const manualTickerMetadata: Record<string, { currency: string; name?: string }> = {};
    for (const ticker of confirmed) {
      const info = preview?.newTickers.find((nt) => nt.ticker === ticker);
      if (!info?.needsManualCurrency) continue;
      const entry = manualMeta[ticker];
      const currency = (entry?.currency || '').trim().toUpperCase();
      if (!currency) {
        setStatus(`Select a currency for ${ticker} before importing — automatic lookup could not find one.`);
        return;
      }
      manualTickerMetadata[ticker] = { currency, name: entry?.name?.trim() || undefined };
    }

    setSubmittingAction('confirm');
    setStatus('Importing...');
    setUnresolvedTickerRows(null);
    try {
      const form = new FormData();
      form.append('file', file);
      // include confirmed tickers as JSON as your UI already does
      form.append('confirmedTickers', JSON.stringify(confirmed));
      if (Object.keys(manualTickerMetadata).length > 0) {
        form.append('manualTickerMetadata', JSON.stringify(manualTickerMetadata));
      }
      form.append('warningFingerprint', preview?.warningFingerprint ?? '');
      if (warningsAcknowledged) form.append('acknowledgeWarnings', 'true');

      const resp = await fetch('/api/import-transactions?stage=confirm', { method: 'POST', body: form });
      const body = await resp.json().catch(() => ({ message: 'Invalid JSON response', rawStatus: resp.status }));
      if (!resp.ok) {
        // display the helpful server error + debug
        const errMsg = body?.message ?? 'Import failed';
        const detail = body?.error ? ` — ${body.error}` : '';
        const debug = body?.debug ? `\nDebug: ${JSON.stringify(body.debug)}` : '';
        const missingDetail = Array.isArray(body?.missingCurrencyDetails) && body.missingCurrencyDetails.length > 0
          ? `\n${body.missingCurrencyDetails.map((d: { ticker: string; reason: string }) => `${d.ticker}: ${d.reason}`).join('\n')}`
          : '';
        setStatus(`${errMsg}${detail}${debug}${missingDetail}`);
        // Batch 5: the preview no longer matches the data (or the file); it
        // must be run again before anything can be confirmed.
        if (resp.status === 409 && body?.code === 'stale_preview') {
          setPreview(null);
          setWarningsAcknowledged(false);
          return;
        }
        // All-or-nothing ticker-resolution abort: the file and preview/checkbox
        // state are deliberately left untouched so the user can tick more
        // boxes and retry the exact same CSV without re-selecting it.
        if (Array.isArray(body?.unresolvedTickerRows) && body.unresolvedTickerRows.length > 0) {
          setUnresolvedTickerRows(body.unresolvedTickerRows);
        }
        return;
      }

      setStatus(body?.message ?? 'Import succeeded');
      // reset UI state as needed
      setPreview(null);
      setFile(null);
      setConfirmedTickers({});
      setManualMeta({});
      setWarningsAcknowledged(false);
      // ensure native input is cleared so selecting a new (or same) file fires onChange
      if (inputRef?.current) inputRef.current.value = '';
    } catch (err: any) {
      setStatus(`Import error: ${String(err)}`);
    } finally {
      setSubmittingAction(null);
    }
  };

  const warningCount = preview?.warnings?.length ?? 0;
  const confirmBlockedByWarnings = warningCount > 0 && !warningsAcknowledged;

  const previewDisabled = !file || isSubmitting;
  const confirmDisabled = isSubmitting || confirmBlockedByWarnings;

  return (
    <main className="mx-auto max-w-xl space-y-3 p-4 pb-24 sm:p-6">
      <h1 className="text-2xl font-bold text-brand-text">Import Transactions</h1>

      <AutomationPanel onPreviewLatest={() => {
        if (isSubmitting) return;
        if (formatId !== 'ibkr_flex') {
          setFormatId('ibkr_flex');
          clearFile();
          setStatus(null);
          setUnresolvedTickerRows(null);
        }
        latestCounter.current += 1;
        setLatestRequest(latestCounter.current);
      }} />

      <Card title="Import a report" icon={FileUp}>
        <label className="block text-sm text-foreground/60">
          <span className="mb-1 block">Report type</span>
          <select
            className="w-full rounded border border-Tdivider bg-background p-2 text-foreground sm:w-auto"
            value={formatId}
            disabled={isSubmitting}
            onChange={(e) => {
              setFormatId(e.target.value);
              clearFile();
              setStatus(null);
              setUnresolvedTickerRows(null);
            }}
          >
            {REPORT_FORMATS.map((f) => (
              <option key={f.id} value={f.id}>{f.label}</option>
            ))}
          </select>
        </label>

        {/* hidden input + visible button + full filename display (tooltip) */}
        <div className="mt-3">
          <input
            id="import-file-input"
            ref={inputRef}
            type="file"
            accept=".csv"
            onChange={(e) => {
              const f = e.target.files?.[0] || null;
              setFile(f);
              setPreview(null);
              setWarningsAcknowledged(false);
              // keep the DOM input value set so user can re-select same file if they clear it explicitly
            }}
            className="sr-only"
          />
          <label htmlFor="import-file-input" className={`${buttonClass('primary')} cursor-pointer`}>
            <Paperclip aria-hidden className="h-4 w-4" />
            <span>Choose File</span>
          </label>
          <div className="mt-2 flex items-center gap-3">
            {file ? (
              <>
                <div title={file.name} className="max-w-full break-words text-sm text-foreground" style={{ wordBreak: 'break-all' }}>
                  {file.name}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    // clear internal state and reset native file input so a subsequent selection (even same filename) will fire onChange
                    setFile(null);
                    setPreview(null);
                    if (inputRef?.current) {
                      inputRef.current.value = '';
                    }
                  }}
                  className={buttonClass('quiet')}
                  aria-label="Clear selected file"
                >
                  Change
                </button>
              </>
            ) : (
              <div className="text-sm text-foreground/60">No file selected</div>
            )}
          </div>
          {format.flow === 'csv' && csvAdvisory(firstLine) && (
            <div className="mt-2 text-sm text-foreground/70">{csvAdvisory(firstLine)}</div>
          )}
        </div>

        {format.flow === 'broker' && (
          <BrokerReportImport format={format} file={file} firstLine={firstLine} onImported={clearFile}
            previewLatestRequest={latestRequest} onPreviewLatestStarted={() => setLatestRequest(null)} />
        )}

        {format.flow === 'csv' && brokerPending && (
          <div className="mt-3"><ExceptionCard tone="attention" title="An earlier broker report import has not finished">Choose its report type to check its result.</ExceptionCard></div>
        )}

        {format.flow === 'csv' && (
          <div className="mt-3">
            <button onClick={handlePreview} className={buttonClass(preview ? 'secondary' : 'primary', previewDisabled)} disabled={previewDisabled}>
              <Upload aria-hidden className="h-4 w-4" />
              {submittingAction === 'preview' ? 'Previewing…' : 'Preview Import'}
            </button>
          </div>
        )}
      </Card>

      {format.flow === 'csv' && (<>
      {status && <p className="text-sm text-brand-text">{status}</p>}

      {unresolvedTickerRows && unresolvedTickerRows.length > 0 && (
        <ExceptionCard tone="blocked" title={`Import aborted — no transactions were imported. ${unresolvedTickerRows.length} row${unresolvedTickerRows.length > 1 ? 's' : ''} reference a ticker that isn't a recognised asset:`}>
          <ul className="divide-y divide-Tdivider">
            {unresolvedTickerRows.map((r, i) => (
              <li key={`${r.row}-${i}`} className="py-1">
                Row {r.row}: {r.ticker} — {r.date} — {r.portfolio} — {r.reason}
              </li>
            ))}
          </ul>
          <div className="text-foreground/70">
            Tick the box for each ticker above under &quot;New Tickers&quot; and select Confirm &amp; Import again — the same file is still selected.
          </div>
        </ExceptionCard>
      )}

      {preview && (
        <Card title="Preview Summary" icon={FileText}>
          <div className="flex flex-wrap gap-1.5" data-testid="csv-counts">
            <StatusTag tone={preview.invalidCount > 0 ? 'blocked' : 'ok'}>{preview.invalidCount > 0 ? 'Validation errors' : 'Validated'}</StatusTag>
            <CountChip count={preview.validCount} label="valid" tone="ok" />
            <CountChip count={preview.invalidCount} label="invalid" tone={preview.invalidCount > 0 ? 'blocked' : 'neutral'} />
            <CountChip count={preview.newTickers.length} label="new tickers" tone={preview.newTickers.length > 0 ? 'attention' : 'neutral'} />
            <CountChip count={warningCount} label="possible duplicates" tone={warningCount > 0 ? 'attention' : 'neutral'} />
          </div>
          <ul className="sr-only">
            <li>Valid transactions: {preview.validCount}</li>
            <li>Invalid rows: {preview.invalidCount}</li>
            <li>New tickers to confirm: {preview.newTickers.length}</li>
            <li>Possible duplicates: {warningCount}</li>
          </ul>

          {preview.warningInfo && preview.warningInfo.length > 0 && (
            <Disclosure summary="Identical rows within this file">
              For information: identical rows within this file (they will each be imported) —{' '}
              {preview.warningInfo.map((g) => `rows ${g.rows.join(', ')}`).join('; ')}.
            </Disclosure>
          )}

          {preview.newTickers.length > 0 && (
            <NewTickersPanel
              newTickers={preview.newTickers}
              confirmedTickers={confirmedTickers}
              setConfirmedTickers={setConfirmedTickers}
              manualMeta={manualMeta}
              setManualMeta={setManualMeta}
            />
          )}
        </Card>
      )}

      {preview && warningCount > 0 && (
        <ExceptionCard tone="attention" title="Possible duplicates — these rows will still be imported if you confirm:">
          <ul className="divide-y divide-Tdivider">
            {preview.warnings!.map((w, i) => (
              <li key={`${w.row}-${w.kind}-${i}`} className="py-1">Row {w.row} ({w.portfolio}): {w.message}</li>
            ))}
          </ul>
          <label className="mt-2 flex items-center gap-2 font-medium">
            <input
              type="checkbox"
              checked={warningsAcknowledged}
              onChange={(e) => setWarningsAcknowledged(e.target.checked)}
            />
            I have reviewed {warningCount} warning{warningCount > 1 ? 's' : ''}
          </label>
        </ExceptionCard>
      )}

      {preview?.omittedNewTickers && preview.omittedNewTickers.length > 0 && (
        <ExceptionCard tone="attention"
          title={`Only the first ${preview.newTickers.length} new tickers are shown above for confirmation. ${preview.omittedNewTickers.length} more new ticker${preview.omittedNewTickers.length > 1 ? 's' : ''} in this file ${preview.omittedNewTickers.length > 1 ? "haven't" : "hasn't"} been checked yet:`}>
          <div style={{ wordBreak: 'break-word' }}>{preview.omittedNewTickers.join(', ')}</div>
          <Disclosure summary="What this means">
            <ul className="list-inside list-disc space-y-1 text-foreground/80">
              <li>You can still tick and confirm the tickers shown above, then select Confirm &amp; Import.</li>
              <li>No transaction rows will be imported while any ticker in this file remains unrecognised — the import will report which rows are still blocked rather than importing part of the file.</li>
              <li>Any asset records you do confirm now will still be created and will remain afterwards.</li>
              <li>Select Preview Import again with this same file still chosen — the tickers you already confirmed will no longer appear as new, making room for the next batch to work through.</li>
              <li>Once every ticker in the file is recognised, the whole transaction batch will import together in one go.</li>
            </ul>
          </Disclosure>
        </ExceptionCard>
      )}

      {preview?.errors && preview.errors.length > 0 && (
        <ExceptionCard tone="blocked" title={`Sample validation errors (first ${Math.min(10, preview.errors.length)}):`}>
          <ul className="divide-y divide-Tdivider">
            {preview.errors.slice(0, 10).map((e) => (
              <li key={e.row} className="py-1">
                Row {e.row}: {e.issues.map((iss) => iss.message ?? JSON.stringify(iss)).join('; ')}
              </li>
            ))}
          </ul>
        </ExceptionCard>
      )}

      {preview && preview.validCount > 0 && (
        <ActionBar hint={confirmBlockedByWarnings ? `Tick "I have reviewed ${warningCount} warning${warningCount > 1 ? 's' : ''}" to continue.` : undefined}>
          <button onClick={handleConfirm} className={buttonClass('primary', confirmDisabled)} disabled={confirmDisabled}>
            {submittingAction === 'confirm' ? 'Importing…' : 'Confirm & Import'}
          </button>
        </ActionBar>
      )}
      </>)}
    </main>
  );
}
