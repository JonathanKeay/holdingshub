// IBKR automated reconciliation: projected (before any write) and binding
// (after a commit) — broker ingestion step 4, Step 2;
// docs/BROKER-INGESTION-DESIGN.md §17 steps 5, 7 and 9.
//
// Server-side only. Database access ONLY through the read-only client (every
// write and database function call refused): this module never writes,
// stores a report, records a run or notifies. The Step 3 runner calls it and
// records the result.
//
//   projected: v2 report -> the import's own preparation and plan (read-only,
//              real baselines) -> control report parsed -> engine self-check
//              -> engine on current rows plus the planned rows as at D ->
//              four-part reconciliation.
//   binding:   the same, on the stored rows after a commit (no added rows);
//              the HoldingsHub figures must equal the projection exactly.

import type { SupabaseClient } from '@supabase/supabase-js';
import { planIbkrReportReadOnly, readOnlyClient, type IbkrReadOnlyPlan } from '@/lib/ingest/ibkrImport';
import { parseIbkrControlReport, type IbkrControlReport } from '@/lib/ingest/adapters/ibkrControlReport';
import { IbkrReportError } from '@/lib/ingest/adapters/ibkr';
import { reconcileIbkr, type IbkrReconciliation, type ReconAnchor, type DeferredRow, type IbkrReconAccount } from '@/lib/ingest/adapters/ibkrReconcile';
import { IBKR_APPROVED_ITEMS, type IbkrApprovedItems } from '@/lib/ingest/adapters/ibkrReconcilingItems';
import { projectFigures, loadLedgerSnapshot, figuresFromSnapshot, liveEngineFigures, compareFigures, type LedgerFigures } from '@/lib/ingest/ledgerProjection';
import type { ImportAsset, ImportAssetAlias } from '@/lib/assetResolution';

export type IbkrReconRequest = {
  supabase: SupabaseClient;
  userId: string;
  now: Date;
  v2Bytes: Uint8Array;
  controlBytes: Uint8Array;
  anchor: ReconAnchor;
  approved?: IbkrApprovedItems;
  previousFxQuantity?: Record<string, string>;
};

export type IbkrReconOutcome = {
  mode: 'projected' | 'binding';
  /** 'stopped' when the reports could not be reconciled at all (see stop). */
  status: IbkrReconciliation['status'] | 'stopped';
  stop?: { code: string; message: string };
  plan?: {
    status: string; counts: Record<string, number>; newRows: number; deferred: number;
    /** The plan's fingerprint, and what the automated gates need (Step 3). */
    fingerprint: string; portfolioIds: string[]; holds: string[]; hardStops: string[]; existingReview: number; newRowTypes: Record<string, number>;
  };
  selfCheck?: { ok: boolean; differences: string[] };
  /** Binding only: the HoldingsHub figures equal the projection exactly. */
  bindingEqualsProjection?: { ok: boolean; differences: string[] };
  reconciliation?: IbkrReconciliation;
  /** HoldingsHub figures used (as at the control date). Portfolio ids only, no account numbers. */
  figures?: LedgerFigures;
};

type Common = { ro: SupabaseClient; plan: Extract<IbkrReadOnlyPlan, { status: 'planned' }>; control: IbkrControlReport };

async function common(req: IbkrReconRequest): Promise<Common | { stop: { code: string; message: string } }> {
  const ro = readOnlyClient(req.supabase);
  let control: IbkrControlReport;
  try { control = parseIbkrControlReport(req.controlBytes); } catch (e) {
    if (e instanceof IbkrReportError) return { stop: { code: e.code, message: e.message } };
    throw e;
  }
  const plan = await planIbkrReportReadOnly({ supabase: req.supabase, userId: req.userId, now: req.now, bytes: req.v2Bytes });
  if (plan.status === 'stopped') return { stop: { code: plan.stop.code, message: plan.stop.message } };
  if (plan.status === 'needs_assets') return { stop: { code: 'needs_assets', message: `The v2 report has tickers that are not assets yet: ${plan.newTickers.join(', ')}.` } };
  return { ro, plan, control };
}

async function reconcile(req: IbkrReconRequest, c: Common, figures: LedgerFigures): Promise<IbkrReconciliation> {
  const [pf, assets, aliases] = await Promise.all([
    c.ro.from('portfolios').select('id, base_currency').in('id', c.plan.portfolios.map((p) => p.id)),
    c.ro.from('assets').select('id, ticker, currency, status, resolved_ticker'),
    c.ro.from('asset_aliases').select('alias, asset_id'),
  ]);
  if (pf.error || assets.error || aliases.error || !pf.data || !assets.data || !aliases.data) throw new Error('Reference data could not be read.');
  const baseOf = new Map((pf.data as { id: string; base_currency: string | null }[]).map((p) => [p.id, String(p.base_currency ?? 'GBP').toUpperCase()]));
  const accounts: IbkrReconAccount[] = c.plan.portfolios.map((p) => ({ portfolioId: p.id, portfolio: p.importName, account: p.account, baseCurrency: baseOf.get(p.id) ?? 'GBP' }));
  const deferred: DeferredRow[] = c.plan.plan.rows.filter((r) => r.outcome === 'deferred').map((r) => {
    const row = c.plan.rows[r.index];
    return { portfolioId: r.portfolio_id, date: row.date, type: row.type, reason: r.reason, cashValue: row.cash_value == null ? null : Number(row.cash_value), label: row.label ?? `row ${r.index + 1}` };
  });
  return reconcileIbkr({
    control: c.control, v2Bytes: req.v2Bytes, now: req.now, accounts, figures, deferred, anchor: req.anchor,
    approved: req.approved ?? IBKR_APPROVED_ITEMS, previousFxQuantity: req.previousFxQuantity,
    assets: assets.data as ImportAsset[], aliases: aliases.data as ImportAssetAlias[],
  });
}

const planSummary = (p: Common['plan']): NonNullable<IbkrReconOutcome['plan']> => ({
  status: p.plan.status, counts: p.plan.counts, newRows: p.plan.newRows.length, deferred: p.plan.rows.filter((r) => r.outcome === 'deferred').length,
  fingerprint: p.plan.fingerprint,
  portfolioIds: p.portfolios.map((x) => x.id),
  holds: p.plan.holds.map((h) => h.code), hardStops: p.plan.hardStops.map((h) => h.code), existingReview: p.plan.existingReview.length,
  newRowTypes: p.plan.newRows.reduce<Record<string, number>>((m, r) => ({ ...m, [r.type]: (m[r.type] ?? 0) + 1 }), {}),
});

/**
 * Projected reconciliation (§17 step 7): nothing is written. The engine runs
 * in memory on the current rows plus the plan's new rows. A failed self-check
 * stops before reconciling.
 */
export async function projectedIbkrReconciliation(req: IbkrReconRequest): Promise<IbkrReconOutcome> {
  const c = await common(req);
  if ('stop' in c) return { mode: 'projected', status: 'stopped', stop: c.stop };
  const D = c.control.header.date;
  const p = await projectFigures(c.ro, c.plan.portfolios.map((x) => x.id), D, c.plan.plan.newRows, req.now.getTime());
  if (!p.selfCheck.ok) {
    return { mode: 'projected', status: 'stopped', plan: planSummary(c.plan), selfCheck: p.selfCheck,
      stop: { code: 'self_check_failed', message: 'The in-memory engine does not equal the live figures; nothing can be projected.' } };
  }
  const reconciliation = await reconcile(req, c, p.projected);
  return { mode: 'projected', status: reconciliation.status, plan: planSummary(c.plan), selfCheck: p.selfCheck, reconciliation, figures: p.projected };
}

/**
 * Binding reconciliation (§17 step 9) of the stored data, after a commit (or
 * when nothing was committed). When the projection is given, the HoldingsHub
 * figures must equal it exactly; any difference is a mismatch.
 */
export async function bindingIbkrReconciliation(req: IbkrReconRequest & { projected?: LedgerFigures }): Promise<IbkrReconOutcome> {
  const c = await common(req);
  if ('stop' in c) return { mode: 'binding', status: 'stopped', stop: c.stop };
  const D = c.control.header.date;
  const ids = c.plan.portfolios.map((x) => x.id);
  const snapshot = await loadLedgerSnapshot(c.ro, ids);
  const figures = await figuresFromSnapshot(snapshot, D);
  const live = compareFigures(figures, await liveEngineFigures(c.ro, ids, D));
  const selfCheck = { ok: live.length === 0, differences: live };
  if (!selfCheck.ok) {
    return { mode: 'binding', status: 'stopped', plan: planSummary(c.plan), selfCheck,
      stop: { code: 'self_check_failed', message: 'The in-memory engine does not equal the live figures.' } };
  }
  const reconciliation = await reconcile(req, c, figures);
  const out: IbkrReconOutcome = { mode: 'binding', status: reconciliation.status, plan: planSummary(c.plan), selfCheck, reconciliation, figures };
  if (req.projected) {
    const differences = compareFigures(req.projected, figures);
    out.bindingEqualsProjection = { ok: differences.length === 0, differences };
    if (differences.length > 0) {
      reconciliation.issues.push({ severity: 'mismatch', code: 'binding_differs_from_projection', portfolio: null,
        message: `The stored figures differ from the projection: ${differences.join('; ')}.` });
      if (reconciliation.status === 'ok' || reconciliation.status === 'new_item') reconciliation.status = 'mismatch';
      out.status = reconciliation.status;
    }
  }
  return out;
}
