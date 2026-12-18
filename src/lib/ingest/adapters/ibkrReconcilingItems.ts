// Approved IBKR reconciling items (broker ingestion; docs/BROKER-INGESTION-DESIGN.md
// §16 batch 2e "Approved TRD reconciling items", §17 "Approved standing IBKR-side
// item: FX Balances quantity").
//
// IBKR-specific. These are the ONLY differences the automated reconciliation
// accepts without pausing. Each is a specific, evidenced, user-approved item;
// none is a tolerance and none permits a similar difference elsewhere. Adding,
// changing or removing an item needs the user's explicit approval and a design
// record. Items are keyed by the portfolio's import name (never an account
// number).

/** A standing Part 2 item: HoldingsHub GBP cash minus (broker GBP cash + GBP cost basis), from one broker record. */
export type ApprovedCashItem = {
  id: string;
  /** Portfolio import name. */
  portfolio: string;
  kind: 'adr_fee_valuation' | 'ibkr_side_gbp' | 'late_fx_posting';
  /** The broker record's date. */
  date: string;
  /** HoldingsHub minus broker, in base currency, exactly as approved. */
  amount: string;
  method: string;
  references: string;
  approved: string;
  /**
   * Approved in the app (Step 4): the detected item's own id (its Forex P/L
   * description and date). When set, only a detection with exactly this id,
   * date and amount in this portfolio is covered.
   */
  detectedId?: string;
};

// Amounts are exact: Amount x Cash Transactions rate + Forex P/L proceeds. The
// exact values of the 2025-02-19 (+0.0082796) and 2026-06-09 (+0.0026125) items
// were approved on 2026-12-18 (design table updated); the exact total,
// -0.2812609, is the total approved on 2026-12-17 (-0.281261) to 6 decimals.
const ADR_METHOD = '|USD fee| x (Forex P/L posting-date rate - Cash Transactions rate) = Amount x CashTxn rate + Forex P/L proceeds (exact)';
const ADR_REF = 'IBKR TRD STK, Cash Transactions "Other Fees" (OTLY ADR fee) and the Forex P/L line for the same fee';

export const IBKR_APPROVED_CASH_ITEMS: readonly ApprovedCashItem[] = [
  { id: 'trd-adr-fee-2022-06-09', portfolio: 'IBKR TRD STK', kind: 'adr_fee_valuation', date: '2022-06-09', amount: '-0.365090', method: ADR_METHOD, references: `${ADR_REF}; posted 2022-06-14 at 0.800350 vs 0.83354; report 2a61c1f3ab4f`, approved: '2026-12-17' },
  { id: 'trd-adr-fee-2023-06-09', portfolio: 'IBKR TRD STK', kind: 'adr_fee_valuation', date: '2023-06-09', amount: '0.064450', method: ADR_METHOD, references: `${ADR_REF}; posted 2023-06-15 at 0.795070 vs 0.78218; report 3aae8cf99da1`, approved: '2026-12-17' },
  { id: 'trd-adr-fee-2024-06-11', portfolio: 'IBKR TRD STK', kind: 'adr_fee_valuation', date: '2024-06-11', amount: '0.003500', method: ADR_METHOD, references: `${ADR_REF}; posted 2024-06-13 at 0.784930 vs 0.78353; report 36173d61f3bf`, approved: '2026-12-17' },
  { id: 'trd-adr-fee-2025-02-19', portfolio: 'IBKR TRD STK', kind: 'adr_fee_valuation', date: '2025-02-19', amount: '0.0082796', method: ADR_METHOD, references: `${ADR_REF} (net of -1.58, +1.58, -1.58); posted 2025-02-20 at 0.794520 vs 0.78928; report b263e0aaa311`, approved: '2026-12-17; exact value 2026-12-18' },
  { id: 'trd-adr-fee-2025-06-10', portfolio: 'IBKR TRD STK', kind: 'adr_fee_valuation', date: '2025-06-10', amount: '0.004987', method: ADR_METHOD, references: `${ADR_REF}; posted 2025-06-13 at 0.740790 vs 0.73680; report b263e0aaa311`, approved: '2026-12-17' },
  { id: 'trd-adr-fee-2026-06-09', portfolio: 'IBKR TRD STK', kind: 'adr_fee_valuation', date: '2026-06-09', amount: '0.0026125', method: ADR_METHOD, references: `${ADR_REF}; posted 2026-06-11 at 0.747440 vs 0.74535; report 3fbff4c1ae8f`, approved: '2026-12-17; exact value 2026-12-18' },
  { id: 'trd-ibkr-side-gbp-2026-09-25', portfolio: 'IBKR TRD STK', kind: 'ibkr_side_gbp', date: '2026-09-25', amount: '0.004000', method: 'statement GBP cash minus the GBP movements in the archived reports (IBKR side, not located)', references: 'IBKR TRD STK Activity Statement 2026-09-25 (GBP 5.827465) vs archived reports 2021-2026 (GBP 5.831465)', approved: '2026-12-17' },
];

/**
 * Late-posted Forex P/L lines (the ADR-fee mechanism) are scanned for NEW
 * items only after this date: the approved items above are complete through
 * the 25 September 2026 baseline (and no new item arose at the 16 and 17
 * December 2026 reconciliations).
 */
export const IBKR_CASH_ITEMS_COMPLETE_THROUGH = '2026-09-25';

/** The approved standing FX Balances quantity item (Part 3), and its last recorded discrepancy. */
export type ApprovedFxQuantityItem = {
  portfolio: string;
  currency: string;
  /** FX Balances quantity minus Cash Report balance, as last recorded and approved. */
  discrepancy: string;
  recordedFor: string;
  approved: string;
};

export const IBKR_APPROVED_FX_QUANTITY_ITEMS: readonly ApprovedFxQuantityItem[] = [
  { portfolio: 'IBKR TRD STK', currency: 'USD', discrepancy: '0.000006021', recordedFor: '2026-12-17', approved: '2026-12-18' },
];

export type IbkrApprovedItems = {
  cash: readonly ApprovedCashItem[];
  cashItemsCompleteThrough: string;
  fxQuantity: readonly ApprovedFxQuantityItem[];
};

export const IBKR_APPROVED_ITEMS: IbkrApprovedItems = {
  cash: IBKR_APPROVED_CASH_ITEMS,
  cashItemsCompleteThrough: IBKR_CASH_ITEMS_COMPLETE_THROUGH,
  fxQuantity: IBKR_APPROVED_FX_QUANTITY_ITEMS,
};

/**
 * A reconciling item approved in the app (Step 4), exactly as the detection
 * reported it, stored in the owner's resume decision (automation_decisions
 * details.approvedItems). Bound to the exact item: portfolio, date, amount
 * and the detection's own id (cash items), or portfolio, currency and the
 * exact new discrepancy (FX quantity).
 */
export type AppApprovedItem =
  | { kind: 'late_fx_posting'; portfolio: string; detectedId: string; date: string; amount: string; method: string; references: string; reconciliationDate: string; fingerprint: string }
  | { kind: 'fx_quantity'; portfolio: string; currency: string; discrepancy: string; previous: string | null; reconciliationDate: string; fingerprint: string };

const DEC_RE = /^-?\d+(\.\d+)?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FP_RE = /^[0-9a-f]{64}$/;
const shortText = (v: unknown, max: number) => typeof v === 'string' && v.length > 0 && v.length <= max;

/** A stored app approval, validated; null when it is not exactly one of the two shapes. */
export function parseAppApprovedItem(o: unknown): AppApprovedItem | null {
  if (!o || typeof o !== 'object') return null;
  const r = o as Record<string, unknown>;
  if (!shortText(r.portfolio, 100) || typeof r.reconciliationDate !== 'string' || !DATE_RE.test(r.reconciliationDate)) return null;
  if (typeof r.fingerprint !== 'string' || !FP_RE.test(r.fingerprint)) return null;
  if (r.kind === 'late_fx_posting') {
    if (!shortText(r.detectedId, 300) || typeof r.date !== 'string' || !DATE_RE.test(r.date) || typeof r.amount !== 'string' || !DEC_RE.test(r.amount)) return null;
    if (!shortText(r.method, 500) || !shortText(r.references, 2000)) return null;
    return { kind: 'late_fx_posting', portfolio: r.portfolio as string, detectedId: r.detectedId as string, date: r.date, amount: r.amount,
      method: r.method as string, references: r.references as string, reconciliationDate: r.reconciliationDate, fingerprint: r.fingerprint };
  }
  if (r.kind === 'fx_quantity') {
    if (typeof r.currency !== 'string' || !/^[A-Z]{3}$/.test(r.currency) || typeof r.discrepancy !== 'string' || !DEC_RE.test(r.discrepancy)) return null;
    if (!(r.previous === null || (typeof r.previous === 'string' && DEC_RE.test(r.previous)))) return null;
    return { kind: 'fx_quantity', portfolio: r.portfolio as string, currency: r.currency, discrepancy: r.discrepancy, previous: r.previous as string | null,
      reconciliationDate: r.reconciliationDate, fingerprint: r.fingerprint };
  }
  return null;
}

/**
 * The approved items used by the reconciliation: the reviewed items above plus
 * those approved in the app, in approval order. An app-approved FX quantity
 * value replaces the earlier value for its portfolio and currency (a change is
 * always a new approval). Pure.
 */
export function withAppApprovals(base: IbkrApprovedItems, approvals: readonly { approvedAt: string; item: AppApprovedItem }[]): IbkrApprovedItems {
  const cash: ApprovedCashItem[] = [...base.cash];
  const fx = new Map(base.fxQuantity.map((x) => [`${x.portfolio}|${x.currency}`, x]));
  for (const { approvedAt, item } of approvals) {
    if (item.kind === 'late_fx_posting') {
      cash.push({ id: `app-${item.fingerprint.slice(0, 12)}`, portfolio: item.portfolio, kind: 'late_fx_posting', date: item.date, amount: item.amount,
        method: item.method, references: item.references, approved: `${approvedAt} (in the app)`, detectedId: item.detectedId });
    } else {
      fx.set(`${item.portfolio}|${item.currency}`, { portfolio: item.portfolio, currency: item.currency, discrepancy: item.discrepancy,
        recordedFor: item.reconciliationDate, approved: `${approvedAt} (in the app)` });
    }
  }
  return { cash, cashItemsCompleteThrough: base.cashItemsCompleteThrough, fxQuantity: [...fx.values()] };
}

/**
 * The accepted starting point of automated reconciliation (§17 Step 2
 * decision, 2026-12-18): IBKR's ending cash per currency on 16 December 2026,
 * from the independently reconciled Activity Statements (ISA 5eb00347d70b,
 * TRD fce7f195d2da). Keyed by portfolio import name. Part 1 rebuilds every
 * currency balance from here. Only a BINDING reconciliation accepted in auto
 * mode may later replace it (Step 5); observe runs never move it.
 *
 * acceptedResiduals: the full unrounded Part 2 residuals of the accepted Step 2
 * reconciliation (D = 17 December 2026), the reference for "change since the
 * last accepted reconciliation" on every run.
 */
export type IbkrReconciliationStart = {
  date: string;
  source: string;
  balances: Record<string, Record<string, string>>;
  acceptedResiduals: { reconciliationDate: string; residuals: Record<string, Record<string, string>> };
};

export const IBKR_RECONCILIATION_START: IbkrReconciliationStart = {
  date: '2026-12-16',
  source: 'Activity Statements 16 Dec 2026 (ISA 5eb00347d70b, TRD fce7f195d2da); accepted as the automation starting point 2026-12-18',
  balances: {
    'IBKR ISA STK': { GBP: '589.31185981', USD: '0' },
    'IBKR TRD STK': { GBP: '5.827464773', USD: '1010.674184979' },
  },
  acceptedResiduals: {
    reconciliationDate: '2026-12-17',
    residuals: { 'IBKR ISA STK': { GBP: '-0.000011075' }, 'IBKR TRD STK': { GBP: '-0.000000839' } },
  },
};
