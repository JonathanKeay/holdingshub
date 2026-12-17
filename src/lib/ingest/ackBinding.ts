// Bound acknowledgements (broker ingestion step 2, batch 2c;
// docs/BROKER-INGESTION-DESIGN.md §3, §9, §16).
//
// Broker-neutral and pure: no database, network or clock. Never changes its inputs.
//
// An acknowledgement ("handled manually") is bound to the exact financial
// values that were reviewed: the report row's, and those of every existing
// transaction it was reviewed against. The stored key carries those
// references and a SHA-256 of their values:
//
//   ack1:{"k":"<planner ack key>","s":["report:<key>","tx:<id>",…],"h":"<sha256>"}
//
// Before every plan the bindings are re-checked against current data. An
// acknowledgement applies only when every bound row still exists in the same
// portfolio with exactly the reviewed financial values. If the broker's
// figures or the stored transaction change, it no longer applies and the item
// comes back for review: an acknowledgement never silently covers a change.
// Unbound keys (anything not in this format) never apply.
//
// The planner (plan.ts) is unchanged: it receives only the keys whose
// binding holds, as before.

import { createHash } from 'node:crypto';
import {
  planIngest, canonicalNumber, FINANCIAL_FIELDS,
  type FinancialRow, type IngestPlan, type PlanInput, type ReportRow, type ExistingTransaction,
} from '@/lib/ingest/plan';

export const BOUND_ACK_PREFIX = 'ack1:';

export type StoredAcknowledgement = { portfolio_id: string; source_key: string };

export type BoundAck = {
  /** The key the planner recognises: a report row's source key, `existing:<id>`, or a stored source key. */
  key: string;
  /** The rows the acknowledgement was reviewed against: `report:<source key>` or `tx:<transaction id>`. */
  sides: string[];
  /** SHA-256 of the portfolio, the sides and their financial values at review. */
  hash: string;
};

const NUMERIC = new Set(['quantity', 'price', 'fee', 'cash_value', 'settle_value', 'cash_fx_to_portfolio', 'split_factor']);

/** The financial values, canonical (1.5 = "1.50"), in FINANCIAL_FIELDS order. */
export function financialValues(r: FinancialRow): unknown[] {
  return FINANCIAL_FIELDS.map((f) => {
    const v = (r as Record<string, unknown>)[f];
    if (NUMERIC.has(f)) {
      const c = canonicalNumber(v as never);
      return c === undefined ? `invalid:${String(v)}` : c;
    }
    return v === undefined ? null : v;
  });
}

export function bindingHash(portfolioId: string, sides: { ref: string; row: FinancialRow }[]): string {
  const parts = [...sides].sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0))
    .map((s) => [s.ref, financialValues(s.row)]);
  return createHash('sha256').update(JSON.stringify(['ack1', portfolioId, parts])).digest('hex');
}

export function encodeBoundAck(b: BoundAck): string {
  return BOUND_ACK_PREFIX + JSON.stringify({ k: b.key, s: [...b.sides].sort(), h: b.hash });
}

export function decodeBoundAck(stored: string): BoundAck | null {
  if (typeof stored !== 'string' || !stored.startsWith(BOUND_ACK_PREFIX)) return null;
  try {
    const o = JSON.parse(stored.slice(BOUND_ACK_PREFIX.length));
    if (typeof o?.k !== 'string' || o.k === '' || typeof o?.h !== 'string' || !/^[0-9a-f]{64}$/.test(o.h)) return null;
    if (!Array.isArray(o.s) || o.s.length === 0 || o.s.some((x: unknown) => typeof x !== 'string' || !/^(report|tx):./.test(x))) return null;
    return { key: o.k, sides: o.s, hash: o.h };
  } catch {
    return null;
  }
}

/** Current rows of one portfolio, by side reference. */
export type SideIndex = Map<string, FinancialRow>;

/**
 * Side references of one plan: every report row by `report:<its source key>`
 * and every existing transaction by `tx:<id>`, per portfolio.
 */
export function sideIndex(input: PlanInput, plan: IngestPlan): Map<string, SideIndex> {
  const out = new Map<string, SideIndex>();
  const get = (pid: string) => { if (!out.has(pid)) out.set(pid, new Map()); return out.get(pid)!; };
  for (const p of input.portfolios) {
    const idx = get(p.portfolioId);
    for (const t of p.existing) idx.set(`tx:${t.id}`, t);
  }
  for (const rp of plan.rows) {
    if (!rp.sourceKey) continue;
    const row: ReportRow | undefined = input.rows[rp.index];
    if (row && row.portfolio_id === rp.portfolio_id) get(rp.portfolio_id).set(`report:${rp.sourceKey}`, row);
  }
  return out;
}

/** Whether a stored acknowledgement's binding holds against current data. */
export function bindingHolds(portfolioId: string, b: BoundAck, index: SideIndex | undefined): boolean {
  if (!index) return false;
  const sides: { ref: string; row: FinancialRow }[] = [];
  for (const ref of b.sides) {
    const row = index.get(ref);
    if (!row || row.portfolio_id !== portfolioId) return false;
    sides.push({ ref, row });
  }
  return bindingHash(portfolioId, sides) === b.hash;
}

export type AcknowledgementResolution = {
  plan: IngestPlan;
  /** Acknowledgements whose binding holds and that were given to the planner. */
  applied: { portfolio_id: string; key: string }[];
  /** Stored acknowledgements of the run's portfolios that did not apply (unbound, or the bound values changed or are gone). */
  notApplied: number;
};

/**
 * Plans with the acknowledgements whose binding holds. First plans without any
 * (source keys do not depend on acknowledgements), checks each stored binding
 * against that plan's report rows and the existing transactions, then plans
 * again with only the holding ones. Deterministic.
 */
export function planWithAcknowledgements(input: PlanInput, stored: StoredAcknowledgement[]): AcknowledgementResolution {
  const bare: PlanInput = { ...input, portfolios: input.portfolios.map((p) => ({ ...p, acknowledgedKeys: [] })) };
  const first = planIngest(bare);
  const index = sideIndex(bare, first);
  const runPids = new Set(input.portfolios.map((p) => p.portfolioId));
  const keys = new Map<string, Set<string>>();
  const applied: { portfolio_id: string; key: string }[] = [];
  let notApplied = 0;
  for (const a of stored) {
    if (!runPids.has(a.portfolio_id)) continue;
    const b = decodeBoundAck(a.source_key);
    if (!b || !bindingHolds(a.portfolio_id, b, index.get(a.portfolio_id))) { notApplied++; continue; }
    if (!keys.has(a.portfolio_id)) keys.set(a.portfolio_id, new Set());
    if (!keys.get(a.portfolio_id)!.has(b.key)) {
      keys.get(a.portfolio_id)!.add(b.key);
      applied.push({ portfolio_id: a.portfolio_id, key: b.key });
    }
  }
  const plan = planIngest({
    ...bare,
    portfolios: bare.portfolios.map((p) => ({ ...p, acknowledgedKeys: [...(keys.get(p.portfolioId) ?? [])].sort() })),
  });
  applied.sort((x, y) => (x.portfolio_id + x.key < y.portfolio_id + y.key ? -1 : 1));
  return { plan, applied, notApplied };
}

/** The financial fields in which two rows differ (for review listings). */
export function differingFields(a: FinancialRow, b: FinancialRow): string[] {
  const va = financialValues(a); const vb = financialValues(b);
  return FINANCIAL_FIELDS.filter((_, i) => JSON.stringify(va[i]) !== JSON.stringify(vb[i]));
}

export type { ExistingTransaction };
