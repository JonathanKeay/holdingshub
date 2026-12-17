# HoldingsHub Accounting & Calculation Specification

**Subtitle:** Validated Accounting Contract — Post IBKR Production Reconciliation

| | |
|---|---|
| **Document version** | 1.1 |
| **Date** | 2026-09-24 |
| **Status** | Validated after IBKR PROD reconciliation (v1.0, 2026-09-23). Amended in v1.1 with findings from Phase 0 characterisation testing. **v1.1 is a documentation amendment only: no accounting behaviour, application code, schema or data was changed.** Later amendment (2026-09-24): the approved C1 fix corrects the BUY/SELL write-time cash fallback for SELLs (§2, §15 item 12); the approved C15 fix makes a blank CSV `cash_value`/`fxrate` mean "not supplied" (§12, §15 item 20); the approved C18 fix makes CSV portfolio-name matching exact (trimmed, case-insensitive) against each portfolio's one effective import name, adding the `portfolios.import_name` column (§12, §15 item 24). Later amendment (2026-09-25): financial transaction editing was removed (C2); transactions are immutable apart from notes, and delete is safety-checked (§15 item 3). Later amendment (2026-09-25): the approved C3 fix rejects a negative DIV/INT/DEP `cash_value` at import; the cash engines are unchanged (§12, §15 item 11). Later amendment (2026-09-25): the approved C11 fix corrects the SELL implied FX and the no-cash SELL proceeds fallback in native realised P&L; cash, cost and base-currency figures are unchanged (§5, §15 item 15). The approved C7 fix removes the silent 1:1 rate fallback for cross-currency SELLs (§5); no DEV figure changed. No stored transaction data was changed. Later amendment (2026-12-16, documentation only): `transactions.source_key` is recorded as non-financial metadata that may be assigned once, by verified historical matching (adoption), and never changed or removed; transactions remain otherwise immutable apart from notes, and no accounting rule changed (§12, "Source keys"). Later amendment (2026-12-17, DEV data only): one specific, approved exception to transaction immutability, a one-off correction of 142 IBKR rows stored before C15 with 0 where the broker report is blank (§15 item 3). The immutability rule itself is unchanged, and no accounting figure changed. Later amendment (2026-12-17, documentation only): the agreed method for reconciling portfolio cash with a mixed-currency broker statement is recorded (§8, "Reconciling portfolio cash with a broker statement"). No accounting rule changed. |
| **Scope** | Describes what HoldingsHub's implementation actually does today, as established by reading the source code and the automated test suite — not what an investment application "ought" to do |
| **Author** | Produced via code-level audit; no application code, schema, migrations, tests, calculations, or PROD data were modified in producing this document |

## Validation statement

This specification was validated by tracing the implementation described below against the completed IBKR production rebuild, which reconciled:

- **458** transactions across both IBKR portfolios (IBKR ISA STK, IBKR TRD STK), spanning 2021–2026
- **8** transfer records (5 `external_in`, 3 `matched`)
- Exact year-end cash checkpoints for every year 2021–2026
- Final IBKR ISA cash: **£16,496.71**
- Final IBKR TRD cash: **£1,366.63**
- **35/35** checks passed in the final PROD reconciliation script, covering transaction counts/types, transfer state, cash (via the live application's own cash function), retained DEV cost/P&L comparisons, and reference-data aliases

**This validation does not prove correctness for transaction types, currencies, or scenarios that were never exercised by the IBKR data.** In particular: no EUR-denominated activity, no BAL rows, no manual Add/Edit-path transactions, and no non-IBKR broker (Trading 212, HL, eToro) data were part of this reconciliation. Section 15 identifies specific gaps and untested paths discovered during this audit.

Characterisation testing on 2026-09-24 (v1.1) identified further defects and edge cases (§15 items 12–23). None of them changes the reconciled figures above; see §15, "Effect on the IBKR reconciliation".

---

## Table of contents

1. [Transaction accounting contract](#1-transaction-accounting-contract)
2. [Cash-leg precedence](#2-cash-leg-precedence)
3. [FX model](#3-fx-model)
4. [Holdings and quantity](#4-holdings-and-quantity)
5. [Cost basis](#5-cost-basis)
6. [P&L](#6-pl)
7. [Transfers](#7-transfers)
8. [Portfolio cash](#8-portfolio-cash)
9. [Portfolio and Global calculations](#9-portfolio-and-global-calculations)
10. [Reliability model](#10-reliability-model)
11. [Precision and rounding](#11-precision-and-rounding)
12. [Import versus accounting responsibilities](#12-import-versus-accounting-responsibilities)
13. [Source-code traceability](#13-source-code-traceability)
14. [Worked examples](#14-worked-examples)
15. [Known technical debt / edge cases](#15-known-technical-debt--edge-cases)
16. [Verification report](#16-verification-report)

---

## 1. Transaction accounting contract

HoldingsHub's core accounting engine recognises transaction rows by a `type` column (free text, no DB constraint on allowed values). The canonicalisation of broker/CSV input into these types happens in the importer (`canonicalizeType`, `src/app/api/import-transactions/route.ts`); the accounting engine itself (`src/lib/queries.ts`) works only with the canonical types below.

A row's downstream treatment is governed by four sets, all defined in `src/lib/queries.ts`:

- `TRANSACTION_TYPE_META` — `{ units, cost, realised }` flags per type, consulted by `applyTransactionToHolding`.
- `ALWAYS_CASH_TYPES = {DIV, INT}` — types that never touch holdings replay at all (income only).
- `REALISED_AFFECTING_TYPES = {SELL, DIV, INT, FEE}` — the exact set that actually computes a `realised_value` contribution (narrower than `TRANSACTION_TYPE_META[type].realised`, which is also true for BUY even though BUY never affects realised P&L).
- `OPEN_COST_AFFECTING_TYPES = {BUY, SELL, TIN, TOT}` — types that touch `total_cost`/`base_total_cost`.

### BUY

| Effect | Behaviour |
|---|---|
| Quantity | `total_shares += qty` |
| Cash | Decreases cash by `abs(cash_value)` in `cash_ccy`. The value is stored at write time by `resolveCashLeg` (§2). Only if it is NULL does the cash calculation fall back to `qty*price+fee` in the **asset** currency (§8) |
| Cost basis | `total_cost += settle_value` (if `settle_ccy` = asset ccy) else `qty*price+fee` |
| Realised cost | Not affected (BUY enters the realised branch's outer `if` per `TRANSACTION_TYPE_META` but matches none of the inner `DIV/INT/FEE/SELL` cases) |
| Realised P&L | Not affected |
| FX | Governed by the cash-leg gate (§2) for the cash side; cost-basis side uses `settle_value`/`settle_ccy` directly, never FX-converted |
| Fee | Added to cost (`qty*price+fee`) |
| Transfer | N/A |
| Reliability | Definition B (base-currency ledger) marks the position unreliable unless `cash_value` is present, in the portfolio base currency, and (if cross-currency) `cash_fx_to_portfolio` is present and positive |

### SELL

| Effect | Behaviour |
|---|---|
| Quantity | `total_shares -= qty` |
| Cash | Increases cash by `abs(cash_value)` in `cash_ccy`. Without a valid explicit value, the write-time fallback stores net proceeds `(qty*price - fee) × rate` (§2, C1 fixed). Only if the stored value is NULL does the cash calculation use `qty*price-fee` in the asset currency (§8) |
| Cost basis | Proportional removal: `costOut = total_cost * (qty / total_shares_before)` |
| Realised cost | `realised_cost += costBasisCash` (cost basis converted to proceeds currency via the SELL row's own implied FX if currencies differ) |
| Realised P&L | `realised_value += proceedsAmount - costBasisCash`. `proceedsAmount` is `abs(cash_value)`; with no `cash_value` it is `max(0, qty*price - fee)` in the asset currency (C11, fixed 2026-09-25; previously `settle_value` = `qty*price + fee`) |
| FX | Same cash-leg gate as BUY for the cash side; realised-cost currency conversion uses `impliedFxFromSellRow`, a **SELL-row-specific implied rate** (`\|cash_value\| / (qty*price - fee)` for a row with a fee; see §5 for the full order, including the C7 fallbacks), never the cached/spot FX table |
| Fee | Deducted from proceeds (`qty*price-fee`); commission is **not** double-counted (see §2) |
| Transfer | N/A |
| Reliability | Same Definition B gating as BUY; an unreliable SELL also permanently taints `base_realised_reliable` |

### DIV

| Effect | Behaviour |
|---|---|
| Quantity | None — `ALWAYS_CASH_TYPES` excludes DIV from holdings replay entirely |
| Cash | `cash[ccy] += abs(cash_value)` (always added, sign forced positive) |
| Cost basis | None |
| Realised P&L | `realised_value += proceedsAmount`, `realised_proceeds += proceedsAmount` — **but only reachable via `applyTransactionToHolding` directly; in the live per-portfolio/Global replay, DIV rows never reach holdings replay at all** because `getPortfoliosWithHoldingsAndCash`/`getAllHoldingsAndCashSummary` filter them out via `ALWAYS_CASH_TYPES` before building `holdingsTxns`. The DIV branch inside `applyTransactionToHolding` is exercised only by unit tests that call it directly. |
| FX | Cash-leg gate applies (`CASH_LEG_TRANSACTION_TYPES` includes DIV). A negative `cash_value` is rejected at import (C3, §12); zero is allowed. A negative value created outside the importer would still be added as `abs()` |
| Fee | N/A |
| Transfer | N/A |
| Reliability | N/A (not part of Definition B's open-cost ledger) |

### INT

Identical treatment to DIV in every respect (same `ALWAYS_CASH_TYPES` exclusion from holdings replay, same cash-leg gate membership, same rejection of a negative `cash_value` at import).

### DEP

| Effect | Behaviour |
|---|---|
| Quantity | None |
| Cash | `cash[ccy] += abs(cash_value)` (the stored sign is ignored), **only when the row's asset is a `CASH.*` ticker** (`requireCashAssetForCashRows` default `true`) |
| Cost basis / Realised | None |
| FX | Cash-leg gate applies. A negative `cash_value` is rejected at import (C3, §12); zero is allowed. A negative value created outside the importer would still be added as `abs()` |
| Transfer | None |
| Reliability | N/A |

### WIT

Same shape as DEP, but `cash[ccy] -= abs(cash_value)`. Unlike DEP, a negative `cash_value` is accepted at import and stored as supplied: its sign agrees with WIT's direction, so it has the same cash effect as the positive amount.

### FEE

| Effect | Behaviour |
|---|---|
| Quantity | None |
| Cash (`calculateCashBalancesMulti`) | `cash[ccy] -= abs(cash_value)`, **gated on `isCashAsset`** — a FEE attached to an ordinary security ticker has **zero cash effect** |
| Cost basis | None |
| Realised P&L (`applyTransactionToHolding`) | `realised_value -= abs(fee)` — this branch is **not** gated on `isCashAsset`, so a security-attached FEE **does** reduce that holding's native `realised_value`, even though it has no cash effect |
| FX | Cash-leg gate applies for the cash-bucket side; signed explicit cash allowed (the sign is preserved in the stored value, §2, but the cash calculation ignores it) |
| Reliability | The Definition B block does not have a FEE case at all — a security-attached FEE changes native `realised_value` but leaves `base_realised_value` completely unchanged |

**This FEE asymmetry (native realised_value affected, cash and base-currency realised both unaffected, when the FEE is attached to a security rather than a CASH.\* ticker) is a known, explicitly documented gap** — see `tests/financial/current-behaviour.cash.spec.ts` "T12b" and `tests/financial/target-spec.pending.spec.ts` ("FEE workstream — stabilisation plan decision 1"). It is not fixed by this document; see §15.

**Import rule (C4, fixed by prevention 2026-09-25).** The import route rejects a FEE on any non-`CASH.*` ticker (§12), so a security-attached FEE can no longer be created. FEE on a `CASH.*` ticker is unchanged. The engine behaviour in the table above is unchanged and still applies to any security FEE created another way (legacy rows or direct SQL; DEV has none). Whether the engine should give such a row a cash effect and a base-ledger effect (T12b) remains a separate, deferred engine-semantics question.

### OTR

| Effect | Behaviour |
|---|---|
| Quantity | None |
| Cash | `cash[ccy] += cash_value` — **signed, added exactly as supplied, never gated on `isCashAsset`**. OTR is HoldingsHub's generic catch-all cash event (withholding tax, ADR fees, account fees, sweep transfers) and is routinely recorded against the security that caused it, not a `CASH.*` row |
| Cost basis / Realised | None |
| FX | Cash-leg gate applies; signed explicit cash allowed |
| Reliability | N/A |

### FXM (Foreign Exchange Movement)

| Effect | Behaviour |
|---|---|
| Quantity | None |
| Cash | `cash[ccy] += cash_value`, **unconditional**, never gated on `isCashAsset`, never derived from quantity/price |
| Cost basis / Realised (holdings) | None — FXM is listed in `TRANSACTION_TYPE_META` with `realised: 0`, so it never contributes to realised P&L |
| FX | **FXM is deliberately excluded from the cash-leg gate.** Its `cash_value` already **is** the final, signed, portfolio-base-currency realised FX gain/loss — there is no native-currency settlement leg to convert. Routing it through `resolveCashLeg` would be wrong: the same-currency branch discards sign via `Math.abs`, and a realised FX loss must stay negative. FXM instead uses `resolveUngatedCashValue`, which passes an explicit value through completely unchanged. |
| Reliability | N/A |

### TIN (security transfer in) — ordinary security ticker

| Effect | Behaviour |
|---|---|
| Quantity | `total_shares += qty` |
| Cash | **None** — an ordinary security TIN's `cash_value`/`cash_ccy` are never consulted by any downstream calculation |
| Cost basis | **Legacy path** (no resolved transfer record): `deriveAssetCostForTIN` — (a) `settle_value` in asset ccy if present, else (b) `cash_value` in asset ccy if present, else (c) `qty*price+fee`, else (d) zero. **Resolved-transfer path** (a `matched`/`external_in` transfer record exists for this transaction id): the frozen `CostParcel.nativeCost` is credited instead, via `applyTransferIn` — see §7 |
| Realised P&L | None (`TRANSACTION_TYPE_META.TIN.realised = 0`) |
| FX | Not gated — an in-kind transfer's settlement cost is asset-currency-denominated and never FX-converted at import or replay time |
| Transfer | Creates a `pending_in` transfer row at import time (via `processImportedTransfers`) unless the row is a `CASH.*` ticker, in which case no transfer row is created at all |
| Reliability | Legacy TIN unconditionally sets `base_cost_reliable = false` (no linked-transfer persistence trusted); a resolved TIN's reliability instead depends on whether the parcel carries a `baseCost` (see §10) |

### TIN — CASH.\* ticker (cash transfer)

A structurally different transaction: **no holdings effect at all** (`isCashTicker(ticker)` excludes it from `holdingsTxns` in both `getPortfoliosWithHoldingsAndCash` and `getAllHoldingsAndCashSummary`). Its only effect is cash: `cash[ccy] += abs(cash_value)` in `calculateCashBalancesMulti`, gated on `isCashAsset` being true (which it is, by definition, for a `CASH.*` ticker). No transfer row is created for it (`selectTransferRelevantRows` explicitly excludes `CASH.*` tickers from the transfer-persistence integration entirely).

### TOT (security transfer out) — ordinary security ticker

| Effect | Behaviour |
|---|---|
| Quantity | `total_shares -= qty` |
| Cash | None |
| Cost basis | Proportional removal, unconditionally: `costOut = total_cost * (qty / total_shares_before)` — this happens via ordinary `applyTransactionToHolding` replay regardless of whether a transfer resolves |
| Realised P&L | None — a transfer is never a disposal |
| FX | Not gated |
| Transfer | Creates a `pending_out` transfer row at import time, capturing a frozen `CostParcel` via `applyTransferOut` at that exact moment |
| Reliability | Legacy/unresolved TOT unconditionally marks `base_cost_reliable = false`; a resolved TOT (matched/external_out) corrects this back to reliable via the frozen parcel's `baseCost`, unless the holding was already unreliable for an unrelated reason, or the position fully closed on this TOT (see §7, §10) |

### TOT — CASH.\* ticker

Mirror of the cash TIN: no holdings effect, cash effect only (`cash[ccy] -= abs(cash_value)`), no transfer row created.

### SPL (stock split)

| Effect | Behaviour |
|---|---|
| Quantity | `total_shares = round(total_shares * split_factor)` |
| Cash | None |
| Cost basis | `total_cost` is **unchanged** — a split creates no value; only `avg_price` (a derived figure) moves |
| Realised P&L | None |
| FX | N/A |
| Transfer | N/A |
| Reliability | Definition B: `base_total_cost` unchanged, `base_avg_cost` recomputed the same way as the native `avg_price` |

`split_factor` is validated by DB CHECK constraint `chk_spl_factor`: required (and `> 0`) exactly when `type = 'SPL'`, forbidden otherwise.

---

## 2. Cash-leg precedence

`resolveCashLeg` (`src/lib/cashLeg.ts`) is the single decision function that sets the stored `cash_value` for every **gated** type: BUY, SELL, DIV, INT, DEP, WIT, FEE, OTR, and `CASH.*` TIN/TOT (`shouldApplyCashLegGate`). The import route reaches it through `resolveRowCashLeg`. The manual Add form (BUY/SELL only) calls `resolveCashLeg` directly. FXM and ordinary-security TIN/TOT are not gated. FXM uses `resolveUngatedCashValue`; the import route stores an ordinary-security TIN/TOT's `cash_value` as supplied, blank as `null` (C15). BAL is not importable and never passes through either function. The function runs at **write time**. It decides the stored value only; the read-time cash calculation (§8) then applies its own per-type sign rules. Current precedence, in order:

```
0. assetCcy/baseCcy known?              -> else BLOCKED
1. settleAbs is a positive finite value? -> else BLOCKED
2. allowSignedExplicitCash && explicitCashValue is finite (any sign, incl. 0)?
      -> OK, cash_value = explicitCashValue exactly as supplied
3. explicitCashValue is POSITIVE finite?
      -> OK, cash_value = explicitCashValue (magnitude only)
3a. fallbackAbs = cashBasisAbs ?? settleAbs  (SELL callers pass |qty*price| - fee)
      fallbackAbs is not a positive finite value? -> BLOCKED (SELL with fee >= qty*price)
4. assetCcy === baseCcy?
      -> OK, cash_value = fallbackAbs (same-currency fallback — TRUE LAST RESORT)
5. explicitFxRate is POSITIVE finite?
      -> OK, cash_value = fallbackAbs * explicitFxRate
6. cachedRateAssetToBase (from fx_rates table, that trade date) is POSITIVE finite?
      -> OK, cash_value = fallbackAbs * cachedRateAssetToBase
7. Nothing usable -> BLOCKED (row is skipped, reported in skippedCashLeg)
```

Notes on the steps:

- `settleAbs` is always `|quantity × price + fee|`, computed by the caller for **every** gated type, SELL included. It is never net proceeds. It is still used for step 1 and for `cash_fx_to_portfolio` on the explicit-value steps 2–3, and `settle_value` is still stored as `quantity × price + fee`.
- `fallbackAbs` (C1 fix, 2026-09-24) is the amount steps 4–6 convert. It equals `settleAbs` for every type except SELL. For a SELL, both callers (import route and manual Add form) pass `cashBasisAbs = |quantity × price| − fee`, the net proceeds. A SELL with `fee ≥ quantity × price` and no strictly positive explicit `cash_value` is BLOCKED at step 3a.
- Step 1 runs before any explicit-value step. A gated row whose `quantity × price + fee` is zero is therefore BLOCKED even when it carries a valid explicit `cash_value`.
- For BUY/SELL and `CASH.*` TIN/TOT, step 3 accepts only a strictly positive value. A blank, zero or negative explicit `cash_value` is ignored, and the row falls through to steps 4–7.
- The cached rate (step 6) is used only when `explicitCashValue` is **null** and no positive `fxrate` was supplied. What counts as null depends on the entry path:
  - **Manual Add form:** a blank cash-value field is passed as `null`, so step 6 can be reached.
  - **CSV import (C15 fixed 2026-09-24):** a blank `cash_value` cell is parsed as `null`, so step 6 can be reached. A cross-currency BUY/SELL with a blank `cash_value` and no positive `fxrate` uses the cached rate for its trade date when one exists (a SELL still converts net proceeds), and is BLOCKED only when none exists. An explicit `0` is not null, so it does not reach step 6.
  - A zero or negative explicit `cash_value` on a cross-currency BUY/SELL without an `fxrate` is likewise BLOCKED on either path.

This exact ordering is the outcome of **three separate fixes made during the IBKR PROD rebuild engagement** (commits `2d03e36`, `d1cd511`, `509fe75`), each triggered by real DEV data:

1. **Cross-currency sign bug** (`2d03e36`): step 3 originally required a strictly positive `explicitCashValue` even for signed cash-impact types, silently flipping a negative explicit value (e.g. a −£1.39 WYNN withholding tax) to positive. Fixed by introducing step 2 (`allowSignedExplicitCash`).
2. **Same-currency-before-signed-explicit bug** (`d1cd511`): step 4 (same-currency) originally ran *before* step 2, so a same-currency signed row (e.g. a −£0.02 `CASH.GBP` OTR) still fell into the same-currency branch's `Math.abs(settleAbs)`, losing its sign. Fixed by moving step 2 ahead of step 4.
3. **Same-currency BUY/SELL fee overstatement** (`509fe75`): step 3 (positive explicit value) also originally ran *after* step 4, so a same-currency SELL with non-zero commission was overstated by exactly 2× the fee (`settleAbs = qty*price+fee` is only correct for BUY; SELL's true net proceeds are `qty*price-fee`, but the same-currency shortcut used `settleAbs` unconditionally). Fixed by moving step 3 ahead of step 4 as well, leaving step 4 as a true last resort. Signed-flag types reach it only when `explicitCashValue` is null. CSV import never lets them: since the C15 fix it skips a signed-flag row with a blank `cash_value` before calling `resolveRowCashLeg` (§12). BUY/SELL and `CASH.*` TIN/TOT also reach it when the explicit value is blank, zero or negative.

### Which types get `allowSignedExplicitCash`

`CASH_LEG_TRANSACTION_TYPES = {DIV, INT, DEP, WIT, FEE, OTR}`. The import route passes `allowSignedExplicitCash = CASH_LEG_TRANSACTION_TYPES.has(type)` to `resolveRowCashLeg`. (`shouldApplyCashLegGate` only decides whether a row is gated at all; it does not set this flag.) For these types, `resolveCashLeg` stores an explicit `cash_value` exactly as supplied: positive, negative or zero. For DIV, INT and DEP a negative value never gets this far on import: the route's validation step rejects the row first (C3, §12).

**Preserving the sign when storing is not the same as using it when calculating.** At read time, `calculateCashBalancesMulti` (and `applyCashTxn`) uses the stored sign **only for OTR**. DIV, INT and DEP add `abs(cash_value)`; WIT and FEE subtract `abs(cash_value)`. For those five types the transaction type sets the direction, and a stored negative value has the same cash effect as its positive magnitude (see §14 WIT/FEE and §15). That is harmless for WIT/FEE but would turn a negative DIV/INT/DEP into an inflow, which is why the import route rejects those rows (C3, §12).

**BUY/SELL and CASH.\* TIN/TOT never set this flag.** Their `cash_value` is always a magnitude; direction comes from the transaction type/quantity, never from the sign of `cash_value`. Setting `allowSignedExplicitCash` for these would be wrong — a BUY's cash effect is always a decrease regardless of what sign a broker export happens to record.

### Avoiding double-counted commission on BUY/SELL

The commission is added to cost on a **BUY** (`quantity*price + fee`) and deducted from proceeds on a **SELL** (`quantity*price - fee`).

Since the C1 fix (2026-09-24), the write-time fallback applies that asymmetry. With no strictly positive explicit `cash_value`, and with `G = quantity × price` and `r` = the explicit FX rate, else the cached rate, else 1 for same currency:

- BUY: `cash_value = (G + fee) × r` (unchanged);
- SELL: `cash_value = (G − fee) × r`, the net proceeds;
- SELL with `G − fee ≤ 0`: BLOCKED, rather than inventing a positive cash amount.

A strictly positive explicit `cash_value` is still used **before** any fallback, exactly as before. `settle_value` keeps its meaning (`G + fee`).

*History:* before the fix, every SELL fallback started from `settleAbs = |G + fee|`, so it overstated net proceeds by exactly `2 × fee` (× rate): e.g. SELL 40 @ £12, fee £3 stored £483 instead of £477; SELL 10 @ $150, fee $10 at 0.8 stored £1,208 instead of £1,192. The third fix only ensured a positive explicit value was used before those fallbacks. The read-time fallback in `calculateCashBalancesMulti` (`qty*price - fee`, §8) does have the correct sign. However, it is reached only when the stored `cash_value` is NULL, which the import route never produces for BUY/SELL. The `mirror_settle_to_cash` trigger also fills a NULL `cash_value` from `settle_value` (`qty*price + fee`) whenever `settle_value` is present.

---

## 3. FX model

| Field | Meaning | Populated by |
|---|---|---|
| `cash_ccy` | Currency of `cash_value` — the portfolio-base-currency cash movement | `resolveRowCashLeg` (import), `mirror_settle_to_cash` DB trigger (BUY/SELL fallback), manual Add form |
| `settle_ccy` | Currency of `settle_value` — the asset/native settlement currency | Import route (`assetMeta[tickerKey]?.currency`) |
| `cash_fx_to_portfolio` | The rate actually used to derive `cash_value` from `settle_value`, when one was used | `resolveCashLeg`'s outcome (`cash_value / settleAbs`, or the explicit/cached rate used) |
| Asset/native currency | The security's own trading currency | `assets.currency` |
| Portfolio base currency | The portfolio's reporting currency | `portfolios.base_currency` |
| Historical/cached FX | A per-trade-date rate from the local `fx_rates` table (`quotes` JSON, GBP-per-unit-foreign keys e.g. `GBPUSD`) | `deriveAssetToBaseRate`, consulted only when the explicit cash value is null and no positive FX rate exists. Reachable from both the manual Add form and CSV import (CSV import since the C15 fix) |

### Authoritative vs. mechanical fields

- **`cash_value`/`cash_ccy` are authoritative** for every cash calculation (`calculateCashBalancesMulti`, `applyCashTxn`) and for Definition B's base-currency cost ledger. They are never re-derived from `settle_value` at read time.
- **`settle_value`/`settle_ccy` are authoritative for native-currency cost basis** (`total_cost`, `avg_price`). A SELL's realised-cost conversion basis is `qty × price − fee` when the SELL has a fee, and `settle_value` only as the fallback (`impliedFxFromSellRow`, §5, C11).
- **`cash_fx_to_portfolio` is never used to recalculate a value, but it _is_ read at replay time as a reliability check** — it is stored as an audit/display field recording what rate was used, and every value consumer reads `cash_value` directly. However, Definition B marks a cross-currency BUY/SELL unreliable unless `cash_fx_to_portfolio` is present and > 0 (§10). On the signed-explicit path it is `cash_value / settleAbs`, which is negative when `cash_value` is negative. On ungated rows (FXM, ordinary TIN/TOT) and SPL it is simply the CSV `fxrate`, unvalidated. A blank `fxrate` cell is stored as `null` and an explicit `0` as `0` (C15 fixed). The one place a rate is *derived fresh from FX inputs* rather than read back is `deriveAssetToBaseRate`, used only at write time (import/manual-add) to compute what `cash_value` should be when no explicit one exists.
- The `trg_transactions_mirror_settle_to_cash` DB trigger mirrors `settle_value`→`cash_value` (and `settle_ccy`→`cash_ccy`) for BUY/SELL rows **only when `cash_value` is still NULL at write time** — a defensive backstop for direct/manual inserts that bypass the cash-leg resolution entirely; the normal import path always supplies `cash_value` explicitly, so this trigger rarely fires for imported data.

### Same-currency handling

When `assetCcy === baseCcy`, no FX conversion is structurally possible or needed; `cash_fx_to_portfolio` is `1` whenever this path is exercised. As of the third cash-leg fix (§2), this is a **last-resort fallback only** — an explicit `cash_value` (signed or positive-only, depending on type) is always preferred even when currencies match.

### What happens when FX cannot be reliably established

`resolveCashLeg` returns `{status: 'blocked', reason}` rather than fabricating a 1:1 conversion. The import route collects every blocked row into `skippedCashLeg` and **excludes it from the insert batch** — the transaction is simply not imported, reported back to the caller, never silently defaulted. `resolveCashLeg` never invents an FX rate. One engine exception exists: `impliedFxFromSellRow` returns `1` when a SELL's `cash_value` or `settle_value` is zero or missing, even if the currencies differ (§1 SELL, §5). The display and chart layers also default a missing FX rate to `1` (`?? 1` in `PerPortfolioTable`, `TotalHoldingsTable`, `MobilePortfolioView`, `mobile/page.tsx` and the `portfolio-series`/`portfolio-changes` routes). `fetchExchangeRatesToGBP` returns only `{GBP: 1}` if the FX API fails and no rate is cached for today (§15 item 14, C6).

---

## 4. Holdings and quantity

All formulas below are from `applyTransactionToHolding` (`src/lib/queries.ts`), the single function responsible for holdings replay; `qty = abs(quantity)` throughout.

| Type | Quantity formula |
|---|---|
| BUY | `total_shares += qty` |
| SELL | `total_shares -= qty` |
| SPL | `total_shares = round(total_shares * split_factor, 6)` |
| TIN (security) | `total_shares += qty` |
| TOT (security) | `total_shares -= qty` |

**Normalisation**: after every transaction, if `total_shares <= 1e-6` it is snapped to exactly `0`, and both `total_cost` and `avg_price` are forced to `0` as well — this prevents floating-point residue from leaving a fully-closed position with a non-zero phantom cost or share count. The same rule also zeroes a **negative** share count. A SELL/TOT larger than the holding by more than `1e-6` still resets shares and cost to zero, but `applyTransactionToHolding` now logs a `console.warn` naming the transaction (§15 item 16, C8). Residue at or below `1e-6` does not warn. One way this happens: a SELL replayed before its same-day BUY because its `created_at` is earlier.

### Stock splits and cost basis

A split **never changes `total_cost`**. `avg_price` is purely derived (`total_cost / total_shares`) and moves inversely to the share-count change. A 2-for-1 forward split (`split_factor = 2`) doubles shares and halves `avg_price`; a 1-for-5 reverse split (`split_factor = 0.2`) reduces shares to a fifth and multiplies `avg_price` by 5. Definition B's `base_total_cost` is likewise unchanged; only `base_avg_cost` is rederived.

---

## 5. Cost basis

**HoldingsHub uses weighted-average cost, not FIFO.** This is established directly from `applyTransactionToHolding`'s SELL/TOT branches: cost removed on a disposal is always a *proportion of the single running `total_cost` figure*, never a queue of individual lots.

### Total cost

- BUY: `total_cost += (settle_value in asset ccy, if present) else qty*price+fee`
- TIN (legacy, unresolved): `total_cost += deriveAssetCostForTIN(...)` (settle_value → same-ccy cash_value → qty*price+fee → 0, in that order)
- TIN (resolved transfer): `total_cost += parcel.nativeCost` (frozen — see §7)

### Cost removed on a SELL/TOT (remaining cost)

```
proportion = qty / total_shares_before
costOut    = total_cost_before * proportion
total_cost = total_cost_before - costOut
total_shares = total_shares_before - qty
```

This is exact weighted-average-cost disposal: every unit sold/transferred out is assumed to carry the *current average* cost, not the cost of any specific earlier lot.

### Unit/average cost

`avg_price = total_shares > 0 ? total_cost / total_shares : 0`, recomputed after every transaction (never stored independently).

### Realised cost

Booked only on SELL: `realised_cost += costBasisCash`, where `costBasisCash` is the weighted-average cost basis removed by this SELL, converted into the proceeds currency if the proceeds currency differs from the asset currency. The rate is taken from the first of these that is available (C11 fixed and C7 fixed 2026-09-25; `impliedFxFromSellRowOrNull` supplies steps 1–4 from the row alone):

1. `|cash_value| / (qty × price − fee)` when the row has a non-zero fee and that net amount is positive (`cash_value` is net proceeds; `settle_value` is `qty × price + fee`);
2. `|cash_value| / |settle_value|` (the rule for a zero fee, or a fee ≥ the gross amount);
3. `|cash_value| / (qty × price − fee)` when `settle_value` is missing;
4. the row's stored `cash_fx_to_portfolio`, if positive;
5. for a genuine zero-proceeds disposal only (`proceedsAmount = 0`, e.g. a worthless share written off for nothing): the holding's own acquisition rate `base_total_cost / total_cost`, read before this SELL removes any cost, and only when the holding's base ledger is reliable (`base_cost_reliable`) and kept in the proceeds currency;
6. last resort: `1`, with a `console.warn` naming the transaction. No reliability flag is set; the warning is the only signal.

Before the C11 fix the rate was always `|cash_value| / |settle_value|`, biased low by twice the fee. Before the C7 fix, whenever steps 1–2 failed the rate was `1` for a cross-currency SELL, so native cost in the asset currency was treated as if it were already in the proceeds currency. The exported `impliedFxFromSellRow` still returns a number (steps 1–4, else `1`).

### Transferred cost basis

See §7 in full. In summary: a **resolved** TIN/TOT (matched or external) inherits/removes cost via a frozen `CostParcel`, captured once at the moment the TOT was first recorded, and applied unconditionally to the destination — never re-derived from transfer-date market value, never dependent on import order.

**Nothing in the codebase implements or references FIFO, LIFO, or specific-lot identification anywhere in the holdings/cost-basis engine.** This was established by reading `applyTransactionToHolding`, `applyTransferOut`/`applyTransferIn`, and the full `tests/financial/current-behaviour.positions.spec.ts` suite (explicitly: "T2 — multiple BUYs / average cost... blends two lots by weighted average cost, not FIFO").

---

## 6. P&L

All formulas from `applyTransactionToHolding`'s realised branch (native ledger) and its Definition B block (base-currency ledger).

| Figure | Native formula | Base-currency (Definition B) formula |
|---|---|---|
| Realised proceeds | `realised_proceeds += proceedsAmount` (SELL/DIV/INT) | `base_realised_proceeds += cashVal` (SELL only) |
| Realised cost | `realised_cost += costBasisCash` (SELL only) | `base_realised_cost += costOut` (SELL only, proportional to `base_total_cost`) |
| Realised P&L | `realised_value += proceedsAmount - costBasisCash` (SELL); `+= proceedsAmount` (DIV/INT); `-= abs(fee)` (FEE) | `base_realised_value += cashVal - costOut` (SELL only, when reliable) |
| Unrealised P&L | **Not computed anywhere in the accounting engine.** Computed independently at the display layer — see below. | Same — no base-currency unrealised figure exists in the engine either |
| Current market value | **Not computed in the accounting engine.** | — |
| Total P&L | No single "total P&L" field exists. The display layer computes `marketValue - totalCost` (unrealised) independently of `realised_value`; nothing sums the two into one figure in the engine. | — |

### Market value / unrealised P&L — a display-layer calculation, not an engine calculation

Unlike every other figure in this document, **market value and unrealised P&L are not produced by `queries.ts`**. They are computed independently, using live prices, in **three separate presentation components**:

- `src/components/PerPortfolioTable.tsx`: `marketValue = h.total_shares * price * multiplier`; `profitLoss = marketValue - totalCost`
- `src/components/TotalHoldingsTable.tsx`: same formula via a local `calcMarketValue(h, prices)` helper
- `src/app/mobile/MobilePortfolioView.tsx`: same formula via a local `mv(h)` callback; `unrealised = mv(h) - h.total_cost`

All three use the identical `total_shares × livePrice × price_multiplier` formula, but as three independent implementations rather than one shared, tested function. See §15.

### Sign conventions

- A BUY's cash effect is always negative (outflow); a SELL's is always positive (inflow).
- `realised_value` is positive for a gain, negative for a loss, in every branch (SELL, DIV/INT, FEE).
- FXM's `cash_value` carries its own natural sign: a realised FX gain is positive, a realised FX loss is negative, passed through completely unchanged.
- `base_realised_value`/`base_realised_cost`/`base_realised_proceeds` follow the same sign conventions as their native counterparts, denominated in the portfolio's base currency instead.

### Native vs. portfolio-base values

Every `Holding` in principle carries two parallel sets of figures:

- **Native**: `total_cost`, `avg_price`, `realised_cost/proceeds/value` — denominated in the *asset's own* currency (except `realised_*`, which is actually denominated in the *contributing transaction's proceeds currency* — usually, but not necessarily, the portfolio base currency; see `Holding.realised_ccy` and §9).
- **Base (Definition B)**: `base_total_cost`, `base_avg_cost`, `base_realised_cost/proceeds/value` — denominated in the *portfolio's* base currency, sourced only from `cash_value`/`cash_ccy` (never retranslated from the native ledger using a spot rate).

---

## 7. Transfers

The `transfers` table (see `supabase/migrations/20260913091500_create_transfers_table.sql`) models an in-specie security transfer with a five-state machine, enforced by DB CHECK constraints as well as the pure builder functions in `src/lib/transfers.ts`.

### States

| Status | `in_transaction_id` | `out_transaction_id` | `native_cost`/`native_ccy` | Meaning |
|---|---|---|---|---|
| `pending_out` | NULL | required | required (frozen at capture) | A TOT has been imported; its source-side cost is captured, awaiting a matching TIN |
| `pending_in` | required | NULL | NULL (enforced by `chk_native_cost_by_status`) | A TIN has been imported; shares/quantity known, **no cost yet** |
| `matched` | required | required | required | Both legs confirmed as the same transfer — an in-app-to-in-app move |
| `external_in` | required | NULL | required | A TIN whose source is outside HoldingsHub (or otherwise unlinkable), with an explicit, asserted historical cost |
| `external_out` | NULL | required | required | A TOT whose destination is outside HoldingsHub (or temporarily unlinked), cost already captured |

Additional fields: `base_cost`/`base_ccy` (optional, portfolio-base equivalent), `base_cost_status` ∈ {`verified`, `unreliable`} (required exactly when `base_cost` is non-null — `chk_base_cost_status_pairing`; also `base_cost` requires `native_cost` non-null — `chk_base_cost_requires_native`), `linked_by` ∈ {`manual`, `import_suggested`, `historical_repair`}.

Both `in_transaction_id` and `out_transaction_id` carry a UNIQUE constraint (`uq_transfers_in_transaction`, `uq_transfers_out_transaction`) — a transaction can never participate in more than one transfer record.

### How a matched transfer preserves cost basis between portfolios

1. At TOT-import time, `captureTransferOut` (`src/lib/transfers.ts`) calls `applyTransferOut` (`src/lib/transferCostBasis.ts`) against the source holding's state *at that exact point in its replay history* — removing shares/cost via the identical weighted-average formula `applyTransactionToHolding`'s own TOT branch would use, and returning a self-contained `CostParcel { quantity, nativeCost, nativeCcy, baseCost?, baseCcy? }`. This parcel is a plain data snapshot — later changes to the source holding cannot retroactively affect it.
2. The parcel is persisted as the `pending_out` row's `native_cost`/`native_ccy`(/`base_cost`/`base_ccy`).
3. When the matching TIN is confirmed (`matchTransfer`), the row transitions to `matched`, carrying the frozen cost fields forward **completely unchanged** — matching never recomputes cost.
4. At holdings-replay time, `resolveTransferParcelForTin` (`src/lib/holdingsTransferIntegration.ts`) looks up the resolved transfer by the TIN's transaction id and returns the same frozen parcel; `applyTransactionToHoldingResolvingTransfers` (`src/lib/queries.ts`) applies it via `applyTransferIn` **instead of** the legacy TIN branch — crediting the destination with exactly the cost that left the source, regardless of how much time passed or in what order the two legs were imported.

The TOT side's ordinary `applyTransactionToHolding` replay still runs unconditionally (removing shares/cost from the source exactly as always) — what a *resolved* TOT additionally gets is a Definition B reliability correction (§10), not a different native-cost calculation.

### How an `external_in` obtains its historical cost basis

`confirmExternalIn` (`src/lib/transfers.ts`) requires an **explicit** `nativeCost`/`nativeCcy` — there is no code path that derives an `external_in` cost from transfer-date market value, price lookups, or any other automatic source. The cost must be supplied by a human (or a script acting under explicit human authorisation) asserting a known historical figure. `base_cost`/`base_ccy` are optional; if supplied, `base_cost_status` is set to `'verified'` — the same trust level as a manual entry anywhere else in the app.

This is exactly how the five March-2024 migrated-ISA parcels (HVO, UKW, PYPL, TSLA, VOD) were repaired during this engagement: their historical costs were independently reconstructed from recovered raw broker Flex exports, cross-checked against externally-supplied figures, and only then written via this exact mechanism.

### Legitimate £0 cost-basis transfers (the POLB.L case)

`confirmExternalIn`'s validation is `cost.nativeCost == null || !isFinite(cost.nativeCost)` — **`0` passes this check** (`0 != null` and `isFinite(0)` is true). A transfer whose genuine historical cost is £0 (POLB.L: an in-specie distribution received at zero cost) is recorded with `native_cost = 0`, `base_cost_status = 'verified'` — **reliable**, not missing. The reliability model (§10) treats "verified zero" and "unknown/missing" as structurally distinct states: `base_cost_status IS NULL` (no cost ever supplied) is different from `base_cost = 0 AND base_cost_status = 'verified'` (a cost was explicitly asserted, and it happens to be zero).

### Which statuses live holdings replay actually consults

`RESOLVED_STATUSES = {matched, external_in}` (TIN side) and `RESOLVED_OUT_STATUSES = {matched, external_out}` (TOT side) — defined in `holdingsTransferIntegration.ts`. `pending_in`/`pending_out` rows are **never** fetched for holdings replay at all (`getPortfoliosWithHoldingsAndCash`'s transfers query filters `.in('status', ['matched','external_in','external_out'])`) — they simply have no effect on holdings, and the underlying TIN/TOT falls through to legacy `applyTransactionToHolding` behaviour exactly as if no transfer record existed.

Separately, `transferImportIntegration.ts`'s candidate-suggestion pool for future-import matching is filtered to `.in('status', ['pending_out','pending_in'])` only — once a row reaches `matched`/`external_in`/`external_out`, it is permanently excluded from ever being resurfaced as a match candidate.

---

## 8. Portfolio cash

### The live algorithm

`calculateCashBalancesMulti` (`src/lib/queries.ts`), called by both `getPortfoliosWithHoldingsAndCash` and `getAllHoldingsAndCashSummary`. Per transaction, in a multi-currency map (`{GBP, USD, EUR}`):

| Type | Sign / rule | Gated on `isCashAsset`? |
|---|---|---|
| BAL | `cash[ccy] += cash_value` (signed, magnitude and sign both from `cash_value`; quantity **not** consulted) | No |
| DIV, INT | `cash[ccy] += abs(cash_value)` | No |
| DEP | `cash[ccy] += abs(cash_value)` | Yes (`requireCashAssetForCashRows`, default true) |
| WIT | `cash[ccy] -= abs(cash_value)` | Yes |
| FEE | `cash[ccy] -= abs(cash_value)` | Yes |
| OTR | `cash[ccy] += cash_value` (signed) | **No** |
| FXM | `cash[ccy] += cash_value` (signed) | **No** |
| BUY | `cash[ccy] -= abs(cash_value)`, else fallback `-(price*qty+fee)` in asset ccy | N/A (not asset-gated) |
| SELL | `cash[ccy] += abs(cash_value)`, else fallback `+(price*qty-fee)` in asset ccy | N/A |
| TIN (CASH.\*) | `cash[ccy] += abs(cash_value)` | Yes (true by definition for this row) |
| TOT (CASH.\*) | `cash[ccy] -= abs(cash_value)` | Yes |
| TIN/TOT (ordinary security), SPL | No cash effect | — |

Final balances are rounded to 2dp and any currency bucket within `1e-9` of zero is dropped from the result entirely.

Currency buckets: only `GBP`, `USD` and `EUR` exist. A null `cash_ccy` defaults to `GBP` for every type except BUY/SELL, which default to the asset's currency. A `cash_ccy` outside the three buckets produces `NaN` in that bucket: `calculateCashBalancesMulti` then drops it silently, while `applyCashTxn` keeps the `NaN` (§15 item 18, C12).

Implementation observation (C14, not a live defect): if a transaction's asset record were missing, `calculateCashBalancesMulti` would treat the row as a GBP non-cash asset, so it could still move cash while being left out of holdings; `applyCashTxn` would throw instead. The database foreign key `transactions_asset_id_fkey` (`transactions.asset_id → assets.id`) prevents such orphan rows, so this is a defensive code path only, not a financial risk in current data.

### All implementations found, and their status

| Implementation | File | Status |
|---|---|---|
| `calculateCashBalancesMulti` | `src/lib/queries.ts` | **Live** — the canonical implementation, used by every current dashboard/API cash figure |
| `applyCashTxn` | `src/lib/portfolio-series-cash.ts` | **Live, duplicated but equivalent** — extracted from `src/app/api/portfolio-series/route.ts` for unit-testability (Next.js route files may only export HTTP handlers). Powers the historical cash-series/charting feature. Each type branch is a line-for-line match of `calculateCashBalancesMulti`'s corresponding branch. `tests/financial/cash-parity.spec.ts` compares the two across every materially distinct branch. It also pins their structural differences: 2 dp rounding and dropping zero amounts, the `requireCashAssetForCashRows` option, missing-asset handling, and `asOf`. |
| `calculateCashBalancesISA_GBP` | `src/lib/queries.ts` (removed) | **Removed** in Phase 1 Batch 1 (commit `a93c858`, 2026-09-24). It was dead code with zero call sites: a GBP-only, single-currency precursor to `calculateCashBalancesMulti`, with an inert sign-handling divergence for BAL rows (`sign = quantity >= 0 ? +1 : -1`, vs. the live implementation's `cash_value`-only signed BAL). |

Per instruction, none of these duplicates were removed or altered in producing v1.0 of this document. `calculateCashBalancesISA_GBP` was later removed in Phase 1 Batch 1 (commit `a93c858`); the two live implementations remain.

### Reconciling portfolio cash with a broker statement (methodology, agreed 2026-12-17)

This describes how HoldingsHub cash is **compared** with a broker. It does not change any rule above.

**What HoldingsHub's figure means for a mixed-currency account.** An IBKR account's rows carry `cash_ccy` GBP, so its cash is one GBP figure, even when the broker also holds USD:
- Each foreign-currency movement is stored at the broker's own rate on the day: `NetCash × FXRateToBase`, or the cash transaction's own rate.
- Realised currency gains and losses arrive as FXM rows, from the broker's Forex P/L ledger.
- Unrealised revaluation of foreign-currency cash is not recorded.

The figure is therefore the broker's GBP cash plus the **GBP cost basis** of its foreign-currency cash. It is not the broker's revalued ending cash. On the IBKR TRD account this identity was verified daily from 2021 to 2026, to the broker's 6-decimal rounding, apart from six itemised ADR-fee items (BROKER-INGESTION-DESIGN.md §16, batch 2e).

**The rule.**
1. **Currency balances.** Each currency balance on the statement equals the balance rebuilt from the broker's reported movements.
2. **Base-currency cash.** HoldingsHub GBP cash equals the statement's GBP cash plus the statement's GBP cost basis of each foreign-currency balance, to the penny.
3. **Revaluation, separately.** The statement's ending cash differs from the figure in part 2 by exactly the broker's reported unrealised currency gain or loss.
4. **Itemised reconciling items, never a tolerance.** Any difference is traced to specific broker records and recorded individually, with its amount, method and references. No balancing entry or adjustment is made. Approving a specific item does not permit similar unexplained differences elsewhere.

For a single-currency account the rule reduces to: ending cash equals HoldingsHub cash, to the penny.

---

## 9. Portfolio and Global calculations

### Security market value

`total_shares × livePrice × price_multiplier`, computed independently in each of the three display components named in §6 — not part of the accounting engine.

### Portfolio market value / total portfolio value

Not computed as a single named function anywhere found in the audit; the per-portfolio tables sum each holding's independently-computed market value plus that portfolio's cash balance at the presentation layer.

### Portfolio cash

§8, scoped to `portfolioTxns = txns.filter(t => t.portfolio_id === pid)` before being passed to `calculateCashBalancesMulti`.

### Cost / gain-loss

Per-holding, from §5/§6 (`total_cost`, `realised_value`, and the display-layer `marketValue - totalCost` unrealised figure).

### Global aggregation across portfolios

`getAllHoldingsAndCashSummary` (`src/lib/queries.ts`) **does blend holdings across every portfolio** — one `Holding` entry per ticker, built by replaying every transaction for that ticker from every portfolio together (excluding `DIV`/`INT` and `CASH.*` rows, same as the per-portfolio path), sorted by the same shared replay ordering (`compareTransactionsForReplay`, `src/lib/transactionOrdering.ts`).

Cost/P&L handling when blending:

- **Native ledger** (`total_cost`, `realised_cost/proceeds/value`): blended without any currency reconciliation — this function does not attempt to convert between currencies at all in the native ledger; a ticker traded in two portfolios with different base currencies still produces one native `total_cost` figure (in the *asset's own* currency, which is unambiguous even across portfolios, since an asset has exactly one currency).
- **`realised_ccy`**: explicitly tracked per ticker via `resolveRealisedCcy` — a single ISO code if every contributing portfolio's realised-affecting transactions shared one base currency, `'MIXED'` if genuinely not, `undefined` if no realised-affecting activity exists. Never silently guessed.
- `realised_ccy` follows `REALISED_AFFECTING_TYPES` (SELL/DIV/INT/FEE). Definition B activation follows `OPEN_COST_AFFECTING_TYPES` (BUY/SELL/TIN/TOT). A FEE on a ticker in a portfolio with a different base currency can therefore set `realised_ccy` to that currency, or to `MIXED`, without affecting Definition B.
- Any non-DIV/INT row on a non-`CASH.*` ticker creates a holding entry, even if it never changes the share count (§15 item 19, C13). This applies to both the per-portfolio and the Global paths.
- **Definition B base-currency ledger** (`base_total_cost`, `base_realised_*`): only activated for a ticker (`holding.base_currency` set) when a pre-scan (`resolveDefinitionBBaseCurrencies`) proves every portfolio that ever fed it a BUY/SELL/TIN/TOT shares exactly one base currency. A genuinely mixed-base-currency ticker is left with `base_currency` unset entirely — the dormant/legacy path, never a guessed blended figure.

### Per-portfolio vs. Global Definition B activation — an important asymmetry

**Per-portfolio** (`getPortfoliosWithHoldingsAndCash`): Definition B is **unconditionally live** for every holding — `base_currency` is set to the portfolio's own `base_currency` before replay begins, since a single portfolio has exactly one base currency by construction. Every holding returned by this function in production today carries populated `base_total_cost`, `base_cost_reliable`, `base_realised_*` fields.

**Global** (`getAllHoldingsAndCashSummary`): Definition B is **conditionally** activated per ticker, only when unambiguous, as described above.

Several code comments elsewhere in the codebase (`holdingsTransferIntegration.ts:85`, `transferCostBasis.ts:57–60`, `queries.ts:46`, `queries.ts:1031`, `definitionBDisplay.ts:11`) described Definition B as "dormant" or stated "no live Holding sets base_currency". That was stale for the per-portfolio path; these comments were corrected in Phase 1 Batch 2 (2026-09-24, comments only). See §15 item 6.

---

## 10. Reliability model

Reliability is tracked at two independent granularities per holding, both defined on the `Holding` type (`src/lib/queries.ts`):

### `base_cost_reliable` — governs the CURRENT OPEN POSITION only

- Starts `true`.
- Set `false` the moment a contributing BUY/SELL lacks a reliable base-currency cash leg: `cash_value` missing, wrong currency, or (cross-currency) `cash_fx_to_portfolio` missing/non-positive.
- Set `false` unconditionally by any **legacy** (unresolved) TIN/TOT.
- Corrected back to `true` by a **resolved** TOT (matched/external_out) with a known `baseCost`, *unless* the holding was already unreliable before this TOT for an unrelated reason, or this TOT closed the position to exactly zero (the full-close reset already handles that case).
- **Legitimately resets to `true`** whenever `total_shares` reaches exactly `0` — there is no open cost left to distrust, and a later fresh BUY starts an independently-verifiable snapshot.
- Says nothing about past realised figures — that is `base_realised_reliable`'s job.

### `base_realised_reliable` — governs the CUMULATIVE, LIFETIME realised total

- Starts `true`.
- Set `false` permanently the moment any disposal's contribution to `base_realised_value/_cost/_proceeds` had to be skipped because the open cost basis was unreliable at that moment.
- **Never resets** — unlike `base_cost_reliable`, a skipped contribution is a permanent, unrecoverable gap in a running lifetime total, even across a full close and later reopening of the same ticker.

### Definitions

| State | Meaning |
|---|---|
| **Reliable** | `base_cost_reliable`/`base_realised_reliable` is `true`; the figure is safe to display as verified |
| **Unreliable** | The flag is `false`; the corresponding `base_*` figure must never be displayed as verified (`baseCostContribution`/`baseRealisedContribution` in `definitionBDisplay.ts` return `{value: 0, incomplete: true}` for these — callers must treat `incomplete` as a hard signal, not silently sum a real zero) |
| **Provisional** | Not a distinct engine state; a `pending_in`/`pending_out` transfer is the closest analogue — its TIN/TOT falls through to legacy behaviour (unreliable base ledger) until resolved |
| **Blocked** | A `resolveCashLeg` outcome (§2), not a holdings-reliability state — the *transaction itself* is refused import, never reaching the ledger at all |

### Specific states covered

- **Missing FX**: a cross-currency BUY/SELL with no usable `cash_fx_to_portfolio` marks `base_cost_reliable = false` for that contribution.
- **Unmatched transfer** (`pending_in`/`pending_out`): TIN/TOT falls through to legacy `applyTransactionToHolding`, which unconditionally sets `base_cost_reliable = false`.
- **Frozen transfer cost**: a `matched`/`external_in`/`external_out` transfer's `CostParcel` is trusted as reliable (native side always; base side only if `parcel.baseCost` is present).
- **Confirmed zero cost**: `base_cost = 0` with `base_cost_status = 'verified'` is reliable — see §7's POLB.L discussion. This is structurally distinct from `base_cost_status IS NULL` (never asserted).
- **Currency mismatch**: `applyTransferIn` throws (rather than silently converting) if the destination holding's currency doesn't match the parcel's — caught by `applyTransactionToHoldingResolvingTransfers` and logged, falling back to legacy TIN behaviour for that row rather than crashing the whole replay.

---

## 11. Precision and rounding

- **Holdings figures**: `total_shares`, `total_cost` and (only while `base_cost_reliable` is true) `base_total_cost` are rounded to **6 decimal places** after every transaction, as are the `CostParcel` figures produced by `applyTransferOut`. The helper is `round(n, dp=6)` (`Math.round(n * 10^dp) / 10^dp`), with identical local copies in `queries.ts` and `transferCostBasis.ts`. Rounding is skipped when a position fully closes, because the figures are then forced to exactly `0`. `avg_price` and `base_avg_cost` are **not** rounded; each is recalculated as cost ÷ shares from the already-rounded figures.
- **Cash balances** (`calculateCashBalancesMulti`): rounded to **2 decimal places** (`Math.round(n * 100) / 100`) — this is output-level rounding, applied once, at the point the balance map is returned, not repeatedly through intermediate steps. It is separate from display formatting (below).
- **Display formatting**: `formatCurrency` (`src/lib/formatCurrency.ts`) formats every displayed money figure to 2 dp. This is a third, presentation-only rounding layer.
- **Realised P&L figures**: not independently rounded in `applyTransactionToHolding` — they accumulate at full floating-point precision across every contributing transaction (visible directly in retained DEV figures used for the PROD reconciliation, e.g. `realised_cost: 26162.773912580295`).
- Rounding is **calculation-level for holdings** (6dp, baked into the replay so subsequent proportional calculations use an already-rounded base), **output-level for cash** (2 dp, applied once when the balance map is returned), and **presentation-level** for every displayed figure (`formatCurrency`).
- **Tolerance used by tests/reconciliation**: unit tests predominantly use `toBeCloseTo(expected, 6)` for native/base cost figures and `toBeCloseTo(expected, 2)` (or looser, e.g. `1`) for cash/display-oriented figures. The PROD reconciliation script used a `1e-4` tolerance for cost/P&L comparisons and `1e-2` (one penny) for cash comparisons.

### Could a displayed £0.01 difference be presentation rather than accounting?

**Yes, plausibly.** Because native/base cost accumulates at up to 6dp of precision through the full transaction history but cash is rounded to 2dp at each `calculateCashBalancesMulti` call, and because `total_cost` is only rounded (not truncated) when non-zero, a genuine sub-penny residue can exist in the underlying `total_cost`/`realised_*` figures that only becomes visible as a 1p rounding difference when two different code paths format the same underlying (slightly different at the 6th decimal) figure to 2dp for display. This was not independently proven with a constructed example during this audit — flagged as a plausible mechanism based on the precision model, not a confirmed defect. See §15.

---

## 12. Import versus accounting responsibilities

### Core accounting responsibility (never the importer's)

- Weighted-average cost-basis maintenance (§5)
- Realised P&L computation, in both the native ledger and the Definition B base-currency ledger (§6). Unrealised P&L and market value are **not** calculated by the accounting engine. The display layer calculates them from engine outputs (`total_shares`, `total_cost`) and live prices (§6, §9, §15 item 5).
- Cash-leg FX resolution precedence and blocking (§2)
- Transfer cost-parcel freezing and crediting (§7)
- Reliability-flag maintenance (§10)
- Calculation-level rounding of holdings figures to 6 dp (`total_shares`, `total_cost`, `base_total_cost` while reliable, and transfer `CostParcel` figures), and the single 2 dp rounding of cash balances when `calculateCashBalancesMulti` returns them (§11). Display formatting, such as `formatCurrency`'s 2 dp output, belongs to the presentation layer. It is not an accounting responsibility.

### Importer responsibility

The importer (`src/app/api/import-transactions/route.ts`) is responsible for:

1. **Canonicalising** whatever type label a broker export uses into one of the twelve canonical types (§1).
2. **Ticker resolution**: exact match against `assets.ticker`/`resolved_ticker` (including a `.L`-suffix toggle), then an explicit `asset_aliases` row, else treated as a new ticker requiring metadata confirmation (`src/lib/assetResolution.ts`). The importer never guesses or heuristically strips a suffix.
3. **Supplying `cash_value`** (the CSV `cash_value` column), which the route treats as already being in the portfolio's base currency. `cash_ccy` is not read from the CSV. It is always set to the portfolio's base currency. For BUY/SELL it must be the positive net cash amount; for a SELL, that is net proceeds after commission (§2).
4. **`settle_value`/`settle_ccy` are not importer inputs.** The route reads no such CSV columns. It always sets `settle_value = quantity × price + fee` (0 for SPL) and `settle_ccy` to the asset's currency. For imported rows, native BUY/TIN cost basis therefore always comes from `quantity × price + fee`. `deriveAssetCostForTIN`'s fallbacks (b)–(d) are reachable only for rows written by other means.
5. **Assigning strictly-increasing `created_at` timestamps** within one import batch (1 ms apart, in CSV row order among the rows actually inserted; a skipped or blocked row does not use up a slot) — required because the single shared replay ordering (`compareTransactionsForReplay` in `src/lib/transactionOrdering.ts`, used by holdings replay, import-time parcel capture and the chart replay) orders by `(date, created_at, type-priority, id)`, and a single-batch INSERT would otherwise give every row an identical `created_at`, collapsing the ordering to an unpredictable UUID tiebreak that can misplace a same-day TOT relative to its intended position.
6. **Never deleting or replacing existing transaction rows** — the import route is purely additive (verified directly: zero `DELETE`/`UPDATE` statements against `transactions` anywhere in the route). "Replacing a year's data" is exclusively an external, separately-scoped operation. Since broker ingestion Phase 1 (2026-12-16) the CSV import writes through the database function `ingest_commit`; it still only inserts, and passes no adoptions. The one update the ingestion foundation can make to an existing row is the one-time assignment of a `source_key` (see "Source keys" below), which changes no financial value.

### Source keys (non-financial metadata, 2026-12-16)

`transactions.source_key` holds a broker's own identifier for a transaction (for example `id:IBKR:…`), so that a broker report can be processed repeatedly or with overlapping periods without importing a transaction twice. The agreed behaviour (design: `docs/BROKER-INGESTION-DESIGN.md` §2–§3):

1. **Non-financial metadata.** No accounting, cash, holdings, cost-basis, P&L, FX, reliability, transfer or replay-ordering calculation reads `source_key`. It is used only by the broker-ingestion code (`src/lib/ingest/plan.ts`, `src/lib/ingest/commit.ts`) to recognise transactions already imported. Rows without a key, including all historical rows, are valid and are accounted for exactly as before.
2. **Assigned on import or by verified historical matching (adoption).** A new row imported from a broker report may carry its key. An existing unkeyed row may receive a key only through adoption: the report row and the existing row are equal in every financial field (portfolio, asset, type, date, quantity, price, fee, `cash_value`, `cash_ccy`, `settle_value`, `settle_ccy`, `cash_fx_to_portfolio`, `split_factor`) and the match is one-to-one (equal numbers of identical report and existing rows; anything else is held for review, never guessed). At commit, `ingest_commit` locks the row and assigns the key only if the row still has no key and its portfolio, asset, type, date, quantity, price, fee and `cash_value` still equal the values seen at preview; otherwise the whole commit is refused and nothing is written.
3. **Write-once.** Once assigned, a key cannot be changed or removed (set back to empty), by anyone: the database trigger `transactions_source_key_write_once` refuses it. A key is unique within its portfolio. Deleting a whole transaction is unaffected and still follows the delete-safety rules (§15 item 3).
4. **Adoption must not change any financial value or accounting result.** Adoption updates only `source_key`. Every financial field, `notes`, `created_at` and the replay order stay exactly as they were, so holdings, cash, cost basis, realised P&L and transfers are unchanged.
   - One existing database trigger, `mirror_settle_to_cash`, runs on every update of a BUY/SELL row and fills an empty `cash_value`/`cash_ccy` from `settle_value`/`settle_ccy`. Because it also runs on insert, a row inserted since it existed is never in that state, and transactions cannot be edited afterwards. On DEV (2026-12-16) none of the 437 BUY/SELL rows is in that state, so adoption cannot trigger it there. **Before the first adoption on PROD, the same read-only check must confirm no PROD row is in that state** (`cash_value` null with `settle_value` set, or `cash_ccy` null with `settle_ccy` set, on BUY/SELL). If any were found, adoption of those rows must not proceed until a separately approved decision.

**Portfolio matching is exact (C18, fixed 2026-09-24).** The CSV `portfolio` value is matched only against the importing user's own portfolios (the query is scoped to the session's `user_id`). Each portfolio accepts exactly one import name, its *effective import name*: `portfolios.import_name` when set, otherwise the display `name`. When `import_name` is set, the display name is **not** also accepted. This lets the display name carry cosmetic detail that the broker export does not: the portfolio displayed as `IBKR ISA STK (U9407868)` has `import_name = 'IBKR ISA STK'`, so the IBKR files keep using `IBKR ISA STK`, and a CSV naming `IBKR ISA STK (U9407868)` is rejected. Portfolios whose display name already equals their CSV name (`ETRO TRD STK`, `T212 ISA STK`, `T212 TRD STK`) have no `import_name`. Surrounding whitespace is removed and letter case is ignored on both sides; otherwise the names must be equal in full (`src/lib/portfolioNameMatch.ts`). Nothing else is normalised: inner spaces, punctuation and other characters must match. There is no substring, starts-with, contains, prefix or "first similar match" fallback, so `ISA` does not match `ISA Account` and `IBKR` does not match `IBKR ISA STK`. A row with no match is rejected with `No matching portfolio for '<name>'`, the same wording whether or not another user has a portfolio of that name. The database enforces one effective import name per owner: a unique index on `(user_id, portfolio_import_key(coalesce(import_name, name)))`, where `portfolio_import_key` trims and lower-cases exactly as the importer does. It therefore also rejects one portfolio's `import_name` equal to another portfolio's display name when that portfolio has no `import_name`. A check constraint rejects an `import_name` that is blank after trimming. If a CSV name ever matched two of the user's portfolios anyway, neither is chosen: the row is rejected with `Portfolio name '<name>' matches more than one of your portfolios; rename them so each name is unique`.

**Blank `cash_value` and `fxrate` cells mean "not supplied" (C15, fixed 2026-09-24).** The route's schema checks for an empty cell *before* numeric coercion (`z.union([z.literal('').transform(() => null), z.coerce.number()])`), so a blank is `null` and an explicit `0` stays `0`. (Before the fix, `z.coerce.number()` ran first and turned `""` into `0`.) A missing column is treated the same as a blank cell. Types whose cash amount must be supplied are skipped when `cash_value` is blank, rather than given an estimate: DIV/INT/DEP/WIT/FEE/OTR and FXM. Each is reported in `skippedCashLeg` with the reason `cash_value is required for <TYPE> rows and was blank; the row was not imported.`, and the rest of the file still imports. Blank `quantity`, `price` and `fee` cells are still read as `0` (outside C15).

**Sign convention for cash types (C3, approved 2026-09-25, "Model A": the type sets the direction).** DIV, INT and DEP always add cash; WIT and FEE always remove cash; OTR (and FXM) is the signed type, where the sign of `cash_value` sets the direction. The import enforces this where the sign would otherwise be silently misread:

| Type | Negative `cash_value` | Zero | Cash effect |
|---|---|---|---|
| DIV, INT, DEP | **Rejected** (invalid row) | Accepted | `+abs(cash_value)` |
| WIT, FEE | Accepted, stored as supplied | Accepted | `−abs(cash_value)` |
| OTR | Accepted, stored as supplied | Accepted | `+cash_value` (signed) |

A rejected row is checked in the validation phase, after portfolio matching. Preview counts it as an invalid row with the reason `Negative cash_value (<value>) is not allowed for <TYPE> rows: <TYPE> always adds cash. Record a negative adjustment as OTR, or as WIT for money leaving the account.` Confirm drops only that row, reports it in `rejectedRows` with the same reason, and imports the rest of the file. A dividend reversal, debit interest or similar negative adjustment should be supplied as OTR (as withholding tax, ADR fees and IBKR minimum-activity fees already are), and money leaving the account as WIT. The check is at the import boundary only: the cash engines are unchanged, so a negative DIV/INT/DEP created another way (for example direct SQL) would still add cash (§15 item 11).

**FEE only on a `CASH.*` ticker (C4, fixed by prevention at import 2026-09-25).** A FEE row whose ticker is not `CASH.*` (checked on the normalised CSV ticker with the same `isCashTicker` the cash-leg gate uses, so it is case-insensitive) is rejected in the validation phase, after portfolio matching and the C3 check. Preview counts it as an invalid row with the reason `FEE rows must use a CASH.* ticker (for example CASH.GBP), not <TICKER>: a FEE on a security is not supported. Record a charge relating to a security as OTR with a negative cash_value.` Confirm drops only that row, reports it in `rejectedRows`, and imports the rest of the file. This applies whatever the currencies, and also when `cash_value` is blank: the row is reported as a C4 rejection rather than a C15 blank-cash skip. A FEE on `CASH.*` is unchanged, and so is every other type on a security (a security-related charge such as an ADR fee is recorded as OTR, as it already is for IBKR). The check is at the import boundary only: the holdings, base-ledger and cash engines are unchanged (§3 FEE, §15 item 1), and the manual Add form cannot create a FEE (BUY/SELL only).

**Rejected and ignored rows.** Rows that fail validation or portfolio matching are rejected and not imported. That includes a row naming another user's portfolio, which is correctly not imported. A row whose ticker is `GBP` is treated as a cash placeholder and ignored, not rejected. When at least one row imports, the success response reports both (C16, fixed 2026-09-24): `rejectedRows` lists each rejected row as `{ row, reason }`, where `reason` is the text the preview shows (the portfolio reason is `No matching portfolio for '<name>'`, which does not reveal whether another user has a portfolio of that name); `ignoredRows` lists each placeholder row the same way. The summary message adds `N rows rejected — failed validation or portfolio matching (see rejectedRows).` and `N 'GBP' placeholder rows ignored (see ignoredRows).` only when there are any, so an import with neither keeps the plain `Imported N transactions.` message. When no row imports, the existing HTTP 400 "No transactions to insert" response is unchanged. An SPL row whose ratio (its `quantity`) is ≤ 0, including a blank quantity, is invalid input (C17, fixed 2026-09-24). Preview counts it as an invalid row, with its CSV row number and the reason `Invalid split ratio: SPL quantity must be greater than 0.`. Confirm refuses the **whole** import with HTTP 400, naming the rows in the message and in `invalidSplitRows` (`{ row, ticker, reason }`). The check runs before any write, so nothing is written in that request: no transactions and no newly confirmed assets. The bad split is never skipped while the rest imports, because later rows for that ticker would then be replayed without the split and misstate the holding (§15 item 22). A split row that already fails portfolio matching keeps that rejection reason and does not abort the import. A negative DIV/INT/DEP row is rejected through the same path (C3, fixed 2026-09-25, see the sign convention above), as is a FEE on a non-`CASH.*` ticker (C4, fixed 2026-09-25).

### Minimum/optional fields per transaction type (the contract for Trading 212 and future brokers) (guidance, not enforced by the route)

| Type | Required | Optional but recommended when broker supplies it |
|---|---|---|
| BUY/SELL | `portfolio`, `ticker`, `type`, `date_time`, `quantity`, `price` | `fee`; `cash_value` (strictly positive, base ccy; for a SELL, net proceeds). A blank, zero or negative value is ignored (step 3) and the fallbacks apply. `fxrate`: a cross-currency row without a positive `cash_value` uses a positive `fxrate`, else the cached rate for the trade date, else it is BLOCKED |
| DIV/INT/DEP/WIT/FEE/OTR | `portfolio`, `ticker`, `type`, `date_time`, `cash_value`, **and** `quantity`/`price`/`fee` such that `quantity × price + fee ≠ 0` (else BLOCKED, §2) | none usable. A blank `cash_value` means the row is skipped and reported (C15); an explicit `0` is imported as zero. A negative `cash_value` is rejected for DIV/INT/DEP (C3) and accepted for WIT/FEE/OTR. A FEE must use a `CASH.*` ticker; on any other ticker it is rejected (C4, enforced). `fxrate` is never used for these types |
| FXM | `portfolio`, `ticker` (a `CASH.*` ticker), `type`, `date_time`, `cash_value` (signed, already in base ccy) | none. Not enforced: the route does not check the ticker is `CASH.*`. A blank `cash_value` means the row is skipped and reported (C15); it is never estimated from `quantity × price + fee`. An explicit `0` is imported as zero |
| TIN/TOT (security) | `portfolio`, `ticker`, `type`, `date_time`, `quantity` | `price`/`fee`. `settle_value`/`settle_ccy` are not read from the CSV. An unresolved TIN's native cost is `quantity × price + fee`, and is zero if price and fee are blank. A resolved transfer uses the frozen parcel (§7). A blank `cash_value` is stored as `null` (C15; before the fix it was stored as `0`). No amount is estimated for a non-cash transfer. An explicit one is stored unconverted and labelled with the portfolio currency. Neither is read downstream |
| TIN/TOT (`CASH.*`) | `portfolio`, `ticker` (`CASH.GBP`/`CASH.USD`/`CASH.EUR`), `type`, `date_time`, `cash_value` (must be positive); also needs `quantity × price + fee ≠ 0` | — |
| SPL | `portfolio`, `ticker`, `type`, `date_time`, `quantity` holding the split ratio (`> 0`; a ratio ≤ 0 or a blank refuses the whole import, C17). There is no `split_factor` CSV column | quantity/price/fee are zeroed regardless of input |

For every gated cash-moving type, a usable explicit `cash_value` is the field that most determines correctness. The importer treats `cash_value` as already being in the portfolio's base currency and reads no `cash_ccy` column. For DIV/INT/DEP/WIT/FEE/OTR, **any** explicit value is used, including `0`, except a negative DIV/INT/DEP, which is rejected (C3). A blank is not a value: the row is skipped (C15). For BUY/SELL and `CASH.*` TIN/TOT, only a strictly positive value is used. Without one, these fall back as follows:

1. **Same currency** (asset ccy = base ccy): BUY `cash_value = qty*price + fee`; SELL `cash_value = qty*price − fee`.
2. **Cross currency**: a positive `fxrate` × the same amount (BUY `qty*price + fee`, SELL `qty*price − fee`); otherwise the cached `fx_rates` rate for the trade date × the same amount, when `cash_value` is blank (not when it is an explicit zero or negative value); otherwise the row is BLOCKED and not imported.

A SELL whose fee is at least `qty*price` and which has no positive `cash_value` is BLOCKED (§2, §15 item 12, C1 fixed). For signed-flag types and FXM, a blank `cash_value` is skipped and reported in `skippedCashLeg` (C15 fixed). The import page shows the response's summary message, which counts the two kinds of skip separately: "N rows skipped — no reliable currency conversion" for rows the cash-leg resolver blocked, and "N rows skipped — required cash_value was blank" for these rows. The per-row reasons are in `skippedCashLeg`.

---

## 13. Source-code traceability

| Calculation | File | Function(s) | Purpose | Test coverage |
|---|---|---|---|---|
| Cash-leg FX resolution | `src/lib/cashLeg.ts` | `resolveCashLeg`, `resolveRowCashLeg`, `shouldApplyCashLegGate`, `resolveUngatedCashValue`, `deriveAssetToBaseRate` | Decide the base-currency cash effect of any cash-moving row | `tests/financial/cash-leg.spec.ts` |
| Holdings replay (native + Definition B) | `src/lib/queries.ts` | `applyTransactionToHolding` | Per-transaction quantity/cost/realised update | `tests/financial/current-behaviour.positions.spec.ts`, `tests/financial/current-behaviour.fx-realised.spec.ts`, `tests/financial/definitionB-base-cost.spec.ts`, `tests/financial/realisedValueCurrencyDomain.spec.ts` |
| Transfer-aware holdings dispatch | `src/lib/queries.ts` | `applyTransactionToHoldingResolvingTransfers` | Choose frozen-parcel vs. legacy TIN/TOT behaviour | `tests/financial/holdingsTransferIntegration.spec.ts` |
| Cash balances (live) | `src/lib/queries.ts` | `calculateCashBalancesMulti` | Multi-currency portfolio cash | `tests/financial/current-behaviour.cash.spec.ts`, `tests/financial/reconciliation.spec.ts`, `tests/financial/cash-parity.spec.ts`, `tests/financial/known-defects.characterisation.spec.ts` |
| Cash balances (series/duplicate) | `src/lib/portfolio-series-cash.ts` | `applyCashTxn` | Historical cash-series charting | `tests/financial/portfolio-series-cash.spec.ts`, `tests/financial/cash-parity.spec.ts`, `tests/financial/known-defects.characterisation.spec.ts` |
| BAL reconciliation preview | `src/lib/queries.ts` | `computeBalancePreview` | Cash-balance-adjustment tool | `tests/financial/reconciliation.spec.ts` |
| Per-portfolio holdings+cash | `src/lib/queries.ts` | `getPortfoliosWithHoldingsAndCash` | Dashboard/mobile per-portfolio view; supports `asOf` point-in-time cutoff | `tests/financial/orchestration.portfolios.spec.ts` (deterministic, in-memory fake Supabase client `tests/financial/fakeSupabase.ts`); also exercised throughout the PROD reconciliation script |
| Global holdings+cash | `src/lib/queries.ts` | `getAllHoldingsAndCashSummary` | Cross-portfolio blended view | `tests/financial/orchestration.global.spec.ts` (deterministic, fake Supabase client); `tests/integration/transferAuthorizationAndFinancial.spec.ts` (partial, via real DEV data) |
| Transfer cost-parcel arithmetic | `src/lib/transferCostBasis.ts` | `applyTransferOut`, `applyTransferIn` | Freeze/credit cost basis across a linked transfer | `tests/financial/transfer-cost-basis.spec.ts` |
| Transfer state-machine builders | `src/lib/transfers.ts` | `captureTransferOut`, `capturePendingIn`, `matchTransfer`, `confirmExternalOut`, `confirmExternalIn` | Pure validators/constructors for each transfer status transition | `tests/financial/transfers.spec.ts` |
| Transfer/holdings bridge (pure lookups) | `src/lib/holdingsTransferIntegration.ts` | `indexResolvedTransfersByTinTransactionId`, `indexResolvedTransfersByOutTransactionId`, `resolveTransferParcelForTin`, `resolveTransferParcelForTot` | Resolve a transaction id to its frozen parcel, if any | `tests/financial/holdingsTransferIntegration.spec.ts` |
| Import → transfer persistence | `src/lib/transferImportIntegration.ts` | `selectTransferRelevantRows`, `captureTransferOutsForGroup`, `processImportedTransfers` | Create `pending_in`/`pending_out` rows for newly-imported TIN/TOT | `tests/financial/transferImportIntegration.spec.ts`, `tests/financial/known-defects.characterisation.spec.ts` (C5) |
| Replay ordering (single shared comparator) | `src/lib/transactionOrdering.ts` | `compareTransactionsForReplay`, `TRANSACTION_TYPE_PRIORITY` (`transferImportIntegration.ts` keeps `compareForReplay` as an alias) | The one replay order used by holdings replay, import-time parcel capture and the chart replay | `tests/financial/ordering.characterisation.spec.ts` (characterises the shared rule and proves the earlier FXM ordering difference was output-inert) |
| Match suggestion ranking | `src/lib/transferMatching.ts` | `suggestTransferMatches` | Rank opposite-leg pending candidates (never auto-confirms) | `tests/financial/transferMatching.spec.ts` |
| Definition B currency/activation rules | `src/lib/definitionBDisplay.ts` | `baseCostContribution`, `baseRealisedContribution`, `resolveDefinitionBBaseCurrencies`, `resolveRealisedCcy`, `resolveUnambiguousBaseCurrency` | Aggregation-safe base-currency contribution rules | `tests/financial/definitionBDisplay.spec.ts`, `tests/financial/definitionBActivation.spec.ts` |
| Import route (canonicalisation, insert, wiring) | `src/app/api/import-transactions/route.ts` | `POST` (preview/confirm stages), `canonicalizeType` | End-to-end CSV → transaction rows → transfer persistence | `tests/import/import-route.characterisation.spec.ts` (confirm stage; session, Supabase client and network mocked via `tests/import/importRouteHarness.ts`); also exercised live throughout the PROD rebuild |
| Ticker resolution | `src/lib/assetResolution.ts` | `resolveImportTicker` | Broker ticker → canonical asset | `tests/import/asset-resolution.spec.ts` |
| Portfolio-name matching | `src/lib/portfolioNameMatch.ts`; DB: `public.portfolio_import_key`, index `portfolios_user_effective_import_name_key` | `effectiveImportName`, `indexPortfoliosByName`, `matchPortfolioByName`, `portfolioNameKey` | CSV `portfolio` value → one of the user's own portfolios, by effective import name (`import_name`, else `name`; trimmed, case-insensitive exact; C18) | `tests/import/portfolio-name-match.spec.ts`, `tests/import/import-route.characterisation.spec.ts` (C18), `tests/db/portfolio-import-name.check.sql` |
| Market value / unrealised P&L | `src/components/PerPortfolioTable.tsx`, `src/components/TotalHoldingsTable.tsx`, `src/app/mobile/MobilePortfolioView.tsx` | inline (`marketValue`/`mv`) | Display-layer live-price valuation | No dedicated unit test found for the market-value/unrealised formula itself |
| Transaction delete safety / notes-only edit | `src/lib/transactionDeleteSafety.ts`, `src/lib/transactionMutations.ts` | `assessTransactionDelete`, `cashEffectOf`, `loadDeleteAssessment`, `deleteTransactionSafely`, `updateTransactionNotes`, `describeWriteError` | Decide whether a hard delete is safe and why not; notes-only update; plain-English write errors | `tests/financial/transaction-delete-safety.spec.ts`, `tests/financial/transaction-mutations.spec.ts`, `tests/components/transactionDialogs.spec.ts` |
| Source keys (non-financial; write-once; adoption) | `src/lib/ingest/plan.ts`, `src/lib/ingest/commit.ts`; DB: `public.ingest_commit`, trigger `transactions_source_key_write_once`, index `transactions_portfolio_source_key_key` | `planIngest`, `confirmIngest` | Recognise already-imported broker transactions; assign a key once to an identical unkeyed row (§12 "Source keys"). Not read by any calculation | `tests/ingest/plan.spec.ts`, `tests/ingest/commit.spec.ts`; DEV database checks `tests/db/broker-ingestion-foundation.check.sql` (write-once, adoption changes only `source_key`), `broker-ingestion-concurrency.check.sh` |
| DB-level cash mirror | `supabase/migrations` (schema function) | `trg_transactions_mirror_settle_to_cash` | Backstop: mirror `settle_value`→`cash_value` for BUY/SELL when `cash_value` is NULL | No application-level test (DB trigger) |

---

## 14. Worked examples

All figures follow the formulas documented above exactly; none introduce a new rule.

### GBP BUY

BUY, qty 100, price £10.00, fee £5.00, GBP portfolio, GBP asset.
`total_cost += 100*10 + 5 = £1,005.00`; `total_shares = 100`; `avg_price = £10.05`.
Cash: `-£1,005.00` (explicit `cash_value` if supplied, else the same fallback formula).

### GBP SELL including commission

Position: 100 shares, `total_cost = £1,005.00` (avg £10.05). SELL qty 40, price £12.00, fee £3.00, explicit `cash_value = £477.00` (`40*12 - 3`).
Cost removed: `proportion = 40/100 = 0.4`; `costOut = £1,005.00 * 0.4 = £402.00`.
`realised_cost += £402.00`; `realised_proceeds += £477.00`; `realised_value += £477.00 - £402.00 = £75.00`.
Cash: `+£477.00` (the explicit, correctly-signed value — **not** the naive `40*12+3 = £483.00`, which would overstate cash by 2×fee if the same-currency fallback were used instead of the explicit value).

### USD security bought from a GBP portfolio

BUY, qty 10, price $150.00, fee $2.00 (AAPL, USD asset), GBP portfolio. Broker-supplied `cash_value = £1,185.98`, `cash_ccy = GBP`, implied `cash_fx_to_portfolio = 1,185.98 / 1,502.00 ≈ 0.7896`.
Native cost: `settle_value` if present in USD, else `10*150+2 = $1,502.00`; `total_cost = $1,502.00` (native ledger, USD).
Base (Definition B): `base_total_cost += £1,185.98` (from `cash_value`, since `cash_ccy = baseCcy = GBP` and `cash_fx_to_portfolio` is present and positive → `reliableRow = true`).

### DIV

DIV, `cash_value = £42.50`, `cash_ccy = GBP`, attached to a GBP holding.
Cash: `+£42.50`. `resolveCashLeg` stores `cash_value = 42.50` via the signed-explicit path. `calculateCashBalancesMulti` then adds `abs(cash_value)`, so a stored `-42.50` would also give `+£42.50`. The importer rejects a negative DIV (C3, §12), so such a row could only come from outside the importer, for example direct SQL. The CSV row also needs a non-zero `quantity × price + fee`, or the row is BLOCKED (§2). If called directly via `applyTransactionToHolding` (not the live per-portfolio replay, which excludes DIV via `ALWAYS_CASH_TYPES`): `realised_value += £42.50`, `realised_proceeds += £42.50`.

### WIT / FEE

WIT, CSV `cash_value = -200.00`, `CASH.GBP` ticker, GBP portfolio.
*Write time:* WIT is in `CASH_LEG_TRANSACTION_TYPES`, so `resolveCashLeg` takes step 2 (signed explicit) and stores `cash_value = -200.00` exactly as supplied, `cash_ccy = GBP`.
*Read time:* `calculateCashBalancesMulti` does not use the stored sign for WIT. It applies WIT's own direction: `cash[GBP] -= abs(-200.00)`, giving **−£200.00**.
The stored sign therefore makes no difference to cash. A WIT stored as `+200.00` (as all WIT rows in the 2026-09-12 DEV snapshot are) gives the same −£200.00.

FEE, CSV `cash_value = -5.00`, `CASH.USD` ticker, **USD-base** portfolio. Stored `cash_value = -5.00`, `cash_ccy = USD`. Cash: `cash[USD] -= abs(-5.00)`, giving **−$5.00**. In a GBP-base portfolio, `resolveCashLeg` would store `cash_ccy = GBP`, because the importer treats `cash_value` as already in base currency. The debit would then hit the GBP bucket, not USD.

### FXM

FXM, `cash_value = -£12.34` (a realised FX loss), `CASH.GBP` ticker, GBP portfolio.
`resolveUngatedCashValue(-12.34, ...)` returns `-12.34` unchanged. Cash: `cash[GBP] += -£12.34`. Never routed through `resolveCashLeg`; never `Math.abs`'d.

### Stock split

Position: 200 shares, `total_cost = £2,000.00` (avg £10.00). SPL, `split_factor = 2` (2-for-1).
`total_shares = round(200 * 2) = 400`; `total_cost` unchanged at `£2,000.00`; `avg_price = £2,000.00 / 400 = £5.00`.

### Matched security transfer

Source holding (portfolio A): 1,000 shares, `total_cost = £5,000.00` (avg £5.00). TOT of 200 shares.
`applyTransferOut`: `proportion = 200/1000 = 0.2`; `nativeCost = round(£5,000.00 * 0.2) = £1,000.00`. Source holding: `800 shares, £4,000.00 cost`. Parcel: `{quantity: 200, nativeCost: £1,000.00, nativeCcy: 'GBP'}`.
Destination holding (portfolio B, same asset, empty before this TIN): `applyTransferIn` credits `total_shares += 200`, `total_cost += £1,000.00` — destination avg cost `£5.00`, exactly matching the source's average at the moment of transfer, regardless of what portfolio B's own price history might otherwise have suggested.

### External-in security transfer

`external_in` confirmation with `nativeCost = £11,974.536`, `nativeCcy = 'GBP'` (the real HVO March-2024 parcel from this engagement). Destination holding credited `total_shares += 44,000`, `total_cost += £11,974.536` via `applyTransferIn` — cost sourced entirely from the explicitly-asserted historical figure, never from any market-price lookup at the transfer date.

### Genuine zero-cost transfer

`external_in` confirmation with `nativeCost = 0`, `nativeCcy = 'GBP'`, `base_cost = 0`, `base_ccy = 'GBP'` (the real POLB.L parcel: 48,337 shares received via in-specie distribution). `confirmExternalIn` accepts `0` (passes `isFinite(0)` and `0 != null`). Destination holding: `total_shares += 48,337`, `total_cost += 0` — the holding is fully valid and `base_cost_reliable` stays `true`; `total_cost = 0` is a verified fact, not a data gap.

---

## 15. Known technical debt / edge cases

1. **FEE attached directly to a security — inconsistent cash/native/base effect (C4). FIXED BY PREVENTION AT IMPORT 2026-09-25; engines unchanged; T12b deferred.** A security-attached FEE reduces native `realised_value` (via `applyTransactionToHolding`) but has **zero cash effect** (`calculateCashBalancesMulti`'s FEE branch is gated on `isCashAsset`) and **zero effect on `base_realised_value`** (the Definition B block has no FEE case). This is explicitly self-documented in the codebase as a known, deliberately-unfixed gap: `tests/financial/current-behaviour.cash.spec.ts` "T12b" and `tests/financial/target-spec.pending.spec.ts` ("FEE workstream — stabilisation plan decision 1", currently `it.skip`). The realised deduction also reads the `fee` column, which is in the asset's currency, and ignores `cash_value`/`cash_ccy`, so a cross-currency FEE is deducted without conversion, and an importer-shaped row (`fee = 0`, amount in `price`/`cash_value`) deducts nothing. **Approved fix (prevention):** the import route rejects a FEE on any non-`CASH.*` ticker (§12); a security-related charge is recorded as OTR. No other path can create a FEE (manual Add is BUY/SELL only, Edit was removed, the Cash Balance tool writes BAL only). A read-only scan of DEV (2026-09-25) found 115 FEE rows, all on `CASH.GBP` in GBP portfolios, and **none** on a security, so no stored row and no figure changes. **Deliberately unchanged:** `applyTransactionToHolding`'s FEE branch, the Definition B ledger, `calculateCashBalancesMulti`/`applyCashTxn`, stored data and the Add form. A security FEE created another way (legacy rows or direct SQL) would still behave as described above. Whether the engine should give it a cash and base-ledger effect (T12b) is a separate, deferred engine-semantics question; `current-behaviour.cash.spec.ts` T12b and the skipped `target-spec.pending.spec.ts` test are kept as they are. Asserted in `tests/import/import-route.characterisation.spec.ts` (the C4 describe block).

2. **BUY/SELL no-explicit-cash fallback — coverage exists at the cash-leg unit level, not in the read-time cash calculation.** Neither the BUY nor the SELL fallback inside `calculateCashBalancesMulti` has a test (no test found). `cash-leg.spec.ts` (79 tests in total, covering all of `resolveCashLeg`) tests the write-time fallbacks in isolation. `tests/financial/current-behaviour.positions.spec.ts`'s T1 BUY test does not supply an explicit `cash_value` and exercises the `qty*price+fee` fallback for **cost basis** only. The read-time fallback is also largely shadowed: the import route never stores a NULL `cash_value` for BUY/SELL, and the `mirror_settle_to_cash` trigger fills NULLs from `settle_value`. Flagged as a coverage gap, not a confirmed defect — the third cash-leg fix's own investigation found every real same-currency BUY row in the six-year IBKR dataset already numerically identical either way. *Update 2026-09-24:* `tests/financial/cash-parity.spec.ts` now covers the NULL-`cash_value` BUY and SELL fallbacks in both cash engines.

3. **Manual Add/Edit transaction paths.**
   - The manual **Add** form (`src/app/transactions/page.tsx`, `handleCreate`) is genuinely restricted to BUY/SELL only (`<select>` hardcoded to those two options, TypeScript-typed `'BUY'|'SELL'`), so its `resolveCashLeg` call omits `allowSignedExplicitCash`. Leaving out the signed flag is correct. A SELL saved with a blank `cash_value` is stored as net proceeds `qty*price − fee` (× rate), or BLOCKED if that is not positive (C1 fixed 2026-09-24; before the fix it was stored as `qty*price+fee`, a 2 × fee overstatement). The form calls `resolveCashLeg` directly, not `resolveRowCashLeg`, and its cache-lookup condition differs slightly (`explicitFxRate == null` rather than a positive-rate check).
   - The manual **Edit** path (C2). **RESOLVED 2026-09-25 by removal.** The former `handleSaveEdit` wrote whatever the edit form supplied straight onto the row with `transactions.update()`. It never called `resolveCashLeg` and never recalculated `settle_value`, `cash_ccy` or `cash_fx_to_portfolio`. As a result, price/fee edits on BUY/SELL were silently ignored, quantity edits were half-applied, and type/ticker changes reinterpreted the stored `cash_value` (for example BUY→SELL swung cash by 2 × `cash_value`). **Approved product decision:** financial transactions are immutable after creation/import. (The only later writes to a transaction are a notes edit and the one-time assignment of the non-financial `source_key`, §12 "Source keys"; neither changes a financial value.) A wrong transaction is deleted and the corrected one added or imported. The Transactions screen now offers only:
     - **View details:** every stored field, plus transfer-link status.
     - **Edit notes:** `updateTransactionNotes` sends only `{ notes }`; a blank note is stored as NULL. Notes feed no calculation; they are read only for transfer-match suggestions, which never auto-confirm.
     - **Delete:** a hard delete, allowed only after `assessTransactionDelete` (`src/lib/transactionDeleteSafety.ts`) passes against freshly loaded data. The check is re-run at confirm time.

     The delete rules all block; none only warns:
     - `TRANSFER_LINKED`: the row is referenced by any `transfers` record, of any status.
     - `FEEDS_TRANSFER_OUT`: a BUY/SELL/TIN/TOT/SPL replaying before a later TOT of the same holding that has a `transfers` record, whose cost parcel was frozen from that history.
     - `SAME_DAY_ORDERING`: an entry (BUY/TIN) sharing its calendar day with an exit (SELL/TOT) or split of the same holding, or the reverse, or a split sharing its day with any other BUY/SELL/TIN/TOT/SPL. A replacement always gets a later `created_at` (and the Add form stores 12:00 UTC against imports' 00:00 UTC), so it would replay after those rows. The replay ordering itself is unchanged and remains a separate accounting-engine issue.
     - `WOULD_OVERSELL`: replaying the holding without the row, with the engine's own functions, makes a SELL/TOT dispose of more shares than are held, where it did not before.
     - `CANNOT_ASSESS`: the row, its security or the transfer records cannot be read.

     Cash-only types (DIV/INT/DEP/WIT/FEE/OTR/FXM/BAL, and CASH.\* TIN/TOT) are allowed. The delete dialog's cash effect is `calculateCashBalancesMulti` applied to the single row. Consequence of `WOULD_OVERSELL`: a wrong BUY that a later SELL depends on is corrected by adding the corrected BUY first and then deleting the wrong one. A wrong split is deleted first and the corrected split re-imported. The database's own foreign key from `transfers` to `transactions` still refuses a transfer-linked delete as a backstop, and its error is translated to plain English. No schema, permission or engine change was made (apart from exporting the existing `isCashTicker`). Asserted in `tests/financial/transaction-delete-safety.spec.ts`, `tests/financial/transaction-mutations.spec.ts` and `tests/components/transactionDialogs.spec.ts`.

   - **Approved exception (2026-12-17, DEV only): the pre-C15 zero-versus-blank correction.** This is one specific, approved, one-off correction. It does not relax the rule above, which still applies to every other row and to any future case.
     - **What:** 142 IBKR transactions created by the 2026-09-23 rebuild, before C15 (2026-09-24), store `0` where the original IBKR report is blank. Before C15, the import turned a blank cell into `0` (§12). The correction set that one field to `NULL`, which is what C15 stores for a blank:
       - 133 FXM rows and 1 SPL: `cash_fx_to_portfolio` from 0 to NULL
       - 8 ISA ordinary-security TIN rows: `cash_value` from 0 to NULL
     - **Evidence:** each of the 142 rows was verified against the original IBKR report for its year (2021–2026). In each case the report row matches every financial field and is blank in the corrected field. The evidence, the per-row list and the scripts are in the protected evidence store (`dryruns/pre-c15-evidence/`, `migrations/pre-c15-zero-correction/`).
     - **How:** after a verified backup, in one database transaction, updating in place by id. Each row had to match its recorded full-row hash before the change, and every other column had to be unchanged after it. Ids, dates, `created_at`, `source_key` and transfer links are unchanged. A rolled-back trial proved the database byte-identical to before.
     - **Effect:** none on any figure. The app's own holdings and cash snapshot (cash per currency, holdings, cost, realised cost, proceeds and value, per portfolio and in total) was byte-identical before and after. This is as expected: on FXM and SPL rows `cash_fx_to_portfolio` is an audit field (item 7), and an ordinary-security TIN's `cash_value` is never consulted (§1 TIN). The Transactions screen now shows these fields as blank instead of 0.
     - **Scope:** IBKR only. Other brokers' stored zeros are untouched. PROD has not been changed and needs its own approval.

4. **Duplicate/legacy cash calculation implementations.** Two live implementations exist (§8): `calculateCashBalancesMulti` and `applyCashTxn` (duplicated; branch logic matches. `tests/financial/cash-parity.spec.ts` compares the two across every materially distinct branch and pins their structural differences — see §8). A third, dead `calculateCashBalancesISA_GBP` (zero call sites, with an inert BAL sign-handling divergence), was removed in Phase 1 Batch 1 (commit `a93c858`). Also, `src/app/api/portfolio-series/route.ts` has its own share-count replay (`applyHoldingTxn`). It uses no 6 dp rounding and no `1e-6` snap. The live duplicates have not been consolidated.

5. **Market value / unrealised P&L is triplicated at the display layer, not centralised in the accounting engine.** `PerPortfolioTable.tsx`, `TotalHoldingsTable.tsx`, and `MobilePortfolioView.tsx` each independently implement the identical `total_shares × livePrice × price_multiplier` formula. No shared `src/lib` function, no dedicated unit test for this formula was found. The `portfolio-series` and `portfolio-changes` API routes also value holdings (shares × price × multiplier) server-side, for charts and daily change. They were not audited in detail.

6. **Stale "dormant Definition B" documentation.** Code comments at `holdingsTransferIntegration.ts:85`, `transferCostBasis.ts:57–60`, `queries.ts:46`, `queries.ts:1031` and `definitionBDisplay.ts:11` describe the Definition B base-currency ledger as dormant / "no live Holding sets base_currency". This is no longer accurate for the per-portfolio path (`getPortfoliosWithHoldingsAndCash`), where `base_currency` has been unconditionally set for every holding since the per-portfolio activation was wired in — confirmed directly, and confirmed empirically by every `base_cost_reliable`/`base_realised_*` figure populated throughout this entire IBKR PROD engagement. It remains accurate only for the Global/blended path's *unresolved* (mixed-currency) tickers. This was a documentation-vs-implementation inconsistency, not a code defect. *Update 2026-09-24:* corrected in Phase 1 Batch 2 (comments only, no executable change), together with other stale comments in `cashLeg.ts`, `transferCostBasis.ts`, `transfers.ts`, `queries.ts`, `PerPortfolioTable.tsx` and `TotalHoldingsTable.tsx`.

7. **`cash_fx_to_portfolio` is largely a write-time audit field, never used to recalculate a value, but read at replay time as a Definition B reliability check.** No holdings/cash calculation reads it back to reconstruct a value; every value consumer reads `cash_value` directly. Definition B does read it to decide whether a cross-currency BUY/SELL is reliable (present and > 0, §10). Worth confirming this is the intended design before any future refactor treats it as load-bearing.

8. **Direct orchestration test coverage.** Until Phase 0, no dedicated test suite exercised `getPortfoliosWithHoldingsAndCash` or `getAllHoldingsAndCashSummary` directly: they were covered only by integration tests against real DEV data and by the ad-hoc scripts used throughout the IBKR rebuild, so their correctness for that engagement rested on the PROD reconciliation's 35/35 pass. Phase 0 (2026-09-24) added deterministic direct tests of both functions, `tests/financial/orchestration.portfolios.spec.ts` and `tests/financial/orchestration.global.spec.ts`, which use the in-memory fake Supabase client `tests/financial/fakeSupabase.ts`. The remaining limitation is that these tests do not exercise a real database or real data volumes.

9. **Possible presentation-level penny differences** — see §11. Plausible mechanism identified (6dp accumulation vs. 2dp display rounding across different code paths); not confirmed with a constructed failing example during this audit.

10. **Broker-dependent assumptions baked into the importer, not the engine.** The `CASH.GBP`/`CASH.USD`/`CASH.EUR` pseudo-ticker convention for representing cash movements as pseudo-security rows is an IBKR-importer-era design choice that the accounting engine now depends on structurally (`isCashTicker`, used throughout §1/§7/§8) — any future broker importer (Trading 212) must either reuse this convention or the accounting engine will need new gating logic. This is not itself a defect, but is the single largest design assumption a new broker importer must respect, per §12.

11. **Negative DIV/INT/DEP values increase cash (C3). FIXED AT THE IMPORT BOUNDARY 2026-09-25; engine unchanged.** For DIV, INT and DEP, `resolveCashLeg` would store a negative explicit `cash_value` exactly as supplied (signed-explicit path, §2), but `calculateCashBalancesMulti` and `applyCashTxn` add `abs(cash_value)`. A negative dividend or interest adjustment, or a negative deposit, would therefore *increase* cash instead of reducing it. (WIT and FEE are unaffected in direction because they always subtract `abs(cash_value)`.) Read-only queries of the DEV database (2026-09-24 and 2026-09-25) found **zero** negative DIV/INT/DEP/WIT/FEE rows; all 78 negative OTR rows are intentional (withholding tax, ADR fees, IBKR ISA minimum-activity fees, one eToro adjustment). **Approved fix (Model A: the type sets the direction):** the import route rejects a DIV/INT/DEP row with a negative `cash_value` in its validation phase. Preview counts it as invalid; confirm reports it in `rejectedRows` and imports the other rows (§12). Negative WIT/FEE and signed OTR are still accepted; zero is accepted for every type. No other import path can create these types (manual Add is BUY/SELL only, Edit was removed, the Cash Balance tool writes BAL only). **Deliberately unchanged:** `calculateCashBalancesMulti`, `applyCashTxn`, OTR, BAL and stored data. A negative DIV/INT/DEP created outside the importer (for example by direct SQL) would therefore still add cash; that engine behaviour stays pinned in `tests/financial/known-defects.characterisation.spec.ts` (C3). No existing row changes its financial result. Asserted in `tests/import/import-route.characterisation.spec.ts` (the C3 describe block).

12. **SELL cash fallback overstated by twice the fee (C1). FIXED 2026-09-24.** When a SELL had no strictly positive explicit `cash_value`, `resolveCashLeg` built its fallback from `settleAbs = |qty × price + fee|`: same-currency `qty × price + fee`, cross-currency `(qty × price + fee) × rate`. Net proceeds are `qty × price − fee`, so the stored value was overstated by `2 × fee` (× rate), on CSV import and in the manual Add form. **Approved rule, now implemented:** a strictly positive explicit `cash_value` stays authoritative; otherwise BUY = `(G + fee) × r` and SELL = `(G − fee) × r` (`G = qty × price`, `r` = explicit FX rate, else cached rate, else 1 for same currency); a SELL with `G − fee ≤ 0` is BLOCKED. `settle_value` stays `G + fee`. Implemented via an optional `cashBasisAbs` input to `resolveCashLeg`/`resolveRowCashLeg`, passed for SELL by the import route and the manual Add form. The change is write-time only: stored rows are not rewritten, and the manual Edit path is unchanged (item 3). Asserted in `tests/financial/known-defects.characterisation.spec.ts` (C1 block) and `tests/import/import-route.characterisation.spec.ts`.

13. **Import-time transfer parcel capture ignores earlier resolved transfers (C5).** `captureTransferOutsForGroup` (`src/lib/transferImportIntegration.ts`) replays the source holding with plain `applyTransactionToHolding`, not the transfer-aware dispatch. If that holding earlier received a resolved (`matched`/`external_in`) TIN, the replay uses that TIN's legacy cost (`quantity × price + fee`) instead of its frozen parcel, so a later TOT's captured `native_cost` can differ from the cost the live engine holds. The capture replay also never sets `base_currency`, so parcels captured at import never carry `base_cost`. This is a genuine latent defect for future chained transfers (A→B→C). It did not affect the IBKR reconciliation (see "Effect on the IBKR reconciliation" below). Pinned as CURRENT behaviour in `tests/financial/known-defects.characterisation.spec.ts`. Not fixed.

14. **Missing FX rates default to 1:1 in display and chart valuation (C6).** If the FX API fails and no rate is cached for today, `fetchExchangeRatesToGBP` returns only `{GBP: 1}`. Display and chart code converts with `fxRates[ccy] ?? 1` (`PerPortfolioTable`, `TotalHoldingsTable`, `MobilePortfolioView`, `mobile/page.tsx`, and the `portfolio-series` and `portfolio-changes` routes). Foreign-currency holdings and cash are then counted at 1:1 in GBP totals, without warning. Stored figures and the accounting engine are unaffected. Not fixed.

15. **SELL realised-cost FX taken from the fee-inclusive settlement amount (C11). FIXED 2026-09-25. C7 (fallback to 1) also FIXED 2026-09-25.** `impliedFxFromSellRow` used `|cash_value| / |settle_value|`. The importer stores a SELL's `settle_value` as `qty × price + fee`, while `cash_value` is net proceeds (`qty × price − fee`), so the implied rate was biased low by twice the fee. On cross-currency SELLs this understated the converted realised cost and overstated native `realised_value` (worked case: implied 0.7894 instead of the true 0.80). A SELL with no `cash_value` also took its realised proceeds from `settle_value`, overstating native realised P&L by `2 × fee`. **Approved engine fix:** (1) for a SELL with a non-zero fee whose net amount `qty × price − fee` is positive, the rate is `|cash_value| / (qty × price − fee)`; a zero fee, or a fee ≥ the gross amount, keeps the previous `|cash_value| / |settle_value|` fallback (no rate is invented); (2) a SELL with no `cash_value` takes proceeds of `max(0, qty × price − fee)` in the asset currency. Only `src/lib/queries.ts` changed: no stored data, importer, cash-leg, trigger or schema change. **Effect on DEV (2026-09-25, read-only replay of the full DEV snapshot through the old and new engines):** 61 of 106 SELLs changed; native realised P&L fell by £463.54 in total (T212 ISA −£165.09, HGLD ISA −£204.16, T212 TRD −£53.81, IBKR TRD −£24.44, IBKR ISA −£16.04; per-SELL replay without resolved transfer parcels: −£463.86). Every other output of `getPortfoliosWithHoldingsAndCash` and `getAllHoldingsAndCashSummary` (cash, native and base open cost, base realised figures and reliability flags) was identical. No fee-zero SELL changed. Definition B (base-currency) figures were never affected, because they are sourced from `cash_value` directly. **C7 (FIXED 2026-09-25, engine only):** when `cash_value` or `settle_value` was zero or missing, a cross-currency SELL's rate fell back to `1`, so native realised P&L treated asset-currency cost as proceeds-currency cost (e.g. a $1,000 position written off for nothing showed −£1,000 instead of −£800). Only `impliedFxFromSellRow` did this: the write-time cash leg blocks rather than assuming `1`, and Definition B marks such rows unreliable. **Approved fix:** the rate order in §5 — the row's net amount when `settle_value` is missing, then its stored `cash_fx_to_portfolio`, then (zero-proceeds disposals only, reliable base ledger only) the holding's acquisition rate, and only then `1` with a `console.warn`. No UI or reliability flag was added. Neither the importer nor the Add form can create an affected row (a cross-currency SELL always gets a positive `cash_value` and `settle_value`, or is blocked); only direct SQL or legacy rows could. **Effect on DEV (2026-09-25, read-only full replay, committed C11 engine vs C7):** every output of `getPortfoliosWithHoldingsAndCash` and `getAllHoldingsAndCashSummary` was identical, native realised included; 0 warnings; all 73 cross-currency SELLs are rated by steps 1–2 exactly as before. Cash, cost and base figures are never affected. Asserted in `tests/financial/sell-fx-fallback.spec.ts`. Asserted in `tests/financial/sell-fee-realised.spec.ts` and `tests/financial/known-defects.characterisation.spec.ts` (C11), and `tests/financial/sell-fx-fallback.spec.ts` (C7).

16. **Oversold positions reset to zero (C8). WARNING ADDED 2026-09-25; DEV data corrected; reset behaviour unchanged.** Normalisation (§4) snaps any `total_shares ≤ 1e-6` to zero shares and zero cost, including a negative count from a SELL/TOT larger than the holding. A same-day SELL whose `created_at` precedes its BUY is replayed first and is booked entirely as realised gain with zero cost. **Warning (engine, no figure change):** when a SELL/TOT quantity exceeds the shares held by more than `1e-6` (the snap tolerance, and the same test as the delete check's `WOULD_OVERSELL`), `applyTransactionToHolding` logs a `console.warn` naming the transaction, ticker, quantity and shares held. It appears in server logs only; there is no on-screen flag. **DEV data (2026-09-25):** the only two oversells in DEV were T212 TRD STK SELLs on 2024-11-07 (HITI 133.3333333 against 133.32 held; XOS 4.33333333 against 4.3329 held). The cause was two legacy split rows stored with truncated factors (HITI 1-for-15 as `0.06666`, XOS 1-for-30 as `0.03333`); the SELL and BUY quantities match the Trading 212 export. With approval, only those two rows' `split_factor` were corrected (to `0.0666666667` and `0.0333333333`) and an audit note appended; no other field or row changed. Full DEV replay: T212 TRD realised P&L improved by £0.179047 (base) and £0.192563 (native); every other output, including cash, shares and open cost, was identical; oversells and warnings fell to 0. PROD was not changed. The reset itself is still pinned as CURRENT behaviour in `tests/financial/orchestration.portfolios.spec.ts`; the warning is asserted in `tests/financial/oversell-warning.spec.ts`.

17. **Gated rows with zero `quantity × price + fee` are blocked despite a valid explicit cash value (C9).** §2 step 1 runs before any explicit-value step, so a DIV/INT/DEP/WIT/FEE/OTR or `CASH.*` TIN/TOT row with a valid `cash_value` but zero quantity, price and fee is rejected and reported in `skippedCashLeg`. The row is rejected, not misstated. Pinned as CURRENT behaviour in `tests/financial/known-defects.characterisation.spec.ts` and `tests/import/import-route.characterisation.spec.ts`. Not fixed.

18. **Cash currency outside GBP/USD/EUR (C12).** The cash maps contain only GBP, USD and EUR buckets. Any other `cash_ccy` produces `NaN`: `calculateCashBalancesMulti` silently drops it, while `applyCashTxn` keeps the `NaN`. The importer always writes the portfolio base currency, so this arises only for a portfolio with another base currency, or for rows written by other means. Pinned as CURRENT behaviour in `tests/financial/known-defects.characterisation.spec.ts`. Not fixed.

19. **Holding entries without shares (C13).** Holdings replay includes every non-DIV/INT row on a non-`CASH.*` ticker. An OTR/FEE/DEP/WIT/BAL/FXM/SPL row on a ticker never bought in that portfolio creates a zero-share, zero-cost holding. Such entries are hidden unless the `show_zero_holdings` setting is on, and no figure is affected. Pinned as CURRENT behaviour in `tests/financial/orchestration.portfolios.spec.ts`. Not fixed.

20. **Blank numeric CSV cells were parsed as zero (C15). FIXED 2026-09-24.** The import schema parsed `cash_value` and `fxrate` with `z.union([z.coerce.number(), z.literal('')])`. `z.coerce.number()` accepts an empty string and returns `0` (zod 4.0.5), so the intended `'' → null` path was never reached, and a blank was indistinguishable from an explicit zero. Consequences for CSV import were:
    - (a) the cached-`fx_rates` fallback (§2 step 6) was unreachable: a cross-currency BUY/SELL with a blank `cash_value` and no positive `fxrate` was BLOCKED, even when a cached rate existed;
    - (b) a DIV/INT/DEP/WIT/FEE/OTR row with a blank `cash_value` was stored with `cash_value = 0` and imported with no cash effect and no warning;
    - (c) FXM and security TIN/TOT stored `0`; the `resolveUngatedCashValue` fallback was unreachable;
    - (d) `cash_fx_to_portfolio` stored `0` wherever the raw CSV `fxrate` is copied (FXM, TIN/TOT, SPL).

    **Approved rule (Option A), now implemented:** blank means "not supplied"; an explicit numeric zero means zero. The schema checks for `''` before coercion. Correcting the parser must not make the importer invent a cash amount where one is required, so DIV/INT/DEP/WIT/FEE/OTR and FXM rows with a blank `cash_value` are skipped and reported in `skippedCashLeg`, instead of falling back to `quantity × price + fee` (which is always positive, so it could have the wrong sign for OTR/FXM). BUY/SELL continue through `resolveCashLeg`, so (a) is fixed, and a SELL on the cached-rate path still uses C1 net proceeds. A security TIN/TOT with a blank `cash_value` stores `null`: it moves no cash, so no amount is invented (its cost still comes from `settle_value`). FXM still uses `resolveUngatedCashValue`, whose `quantity × price + fee` fallback is no longer reached from import. A blank pass-through `fxrate` is stored as `null`. The import summary message counts blank-cash skips separately from cash-leg (currency-conversion) blocks. `cashLeg.ts` is unchanged. The change is write-time only: stored rows are not rewritten. Blank `quantity`/`price`/`fee` handling is unchanged and outside C15. Asserted in `tests/import/import-route.characterisation.spec.ts` (the C15 describe block and the updated per-type tests).

21. **Rejected import rows were not reported when other rows succeeded (C16). FIXED 2026-09-24.** Rows failing schema validation or portfolio matching are dropped. That includes a row naming another user's portfolio, which is correctly not imported. Before the fix, when at least one row imported, the success response contained only `message`, `skippedCashLeg` and `transferResult`, so the dropped rows were not reported, and `GBP` placeholder rows were skipped without being counted anywhere. **Approved fix (reporting only):** the success response now also contains `rejectedRows` and `ignoredRows` (each `{ row, reason }`), and the message counts them (§12). Which rows import, reject or are ignored is unchanged, the portfolio-mismatch wording is unchanged, and the preview response and the all-rows-dropped HTTP 400 response are unchanged. The import page still shows only the message. Asserted in `tests/import/import-route.characterisation.spec.ts` (the C16 describe block).

22. **A zero split ratio aborted the whole import with a server error (C17). FIXED 2026-09-24.** Before the fix, an SPL row with a ratio ≤ 0 (including a blank quantity, which is read as 0) passed validation and preview, then threw while confirm built its rows. The request failed with HTTP 500 (`Server error during import — Error: Invalid split ratio in CSV for SPL (row with ticker <ticker>)`). The ticker was named but not the CSV row number, and the response carried part of the server stack trace. No transactions were inserted, but new assets confirmed in the same request had already been created. **Approved fix (all-or-nothing validation):** the ratio is checked in the validation phase. Preview reports the row as invalid with its row number and the reason `Invalid split ratio: SPL quantity must be greater than 0.`. Confirm refuses the whole import with HTTP 400 before any write (§12), so it no longer creates confirmed assets either. Skipping only the bad split was rejected, because later rows for that ticker would be replayed without the split and could oversell the holding, which C8 would then silently reset. Valid splits (ratio > 0) are unchanged, and quantity parsing for other types is unchanged. The old in-loop check remains as an unreachable safeguard. Asserted in `tests/import/import-route.characterisation.spec.ts` (the C17 describe block).

23. **Duplicated ordering and cash-ticker helpers have diverged (C10).**
    - **Ordering — resolved in Phase 2 Batch 1 (2026-09-24).** In the application (`src/`), `TYPE_PRIORITY` and its comparator previously existed in three copies (`queries.ts`, `transferImportIntegration.ts`, `portfolio-series/route.ts`), and only `queries.ts` ranked FXM (99). These three duplicated application comparators were consolidated into one shared comparator, `compareTransactionsForReplay` in `src/lib/transactionOrdering.ts`, using the `queries.ts` rule unchanged. `tests/financial/ordering.characterisation.spec.ts` characterises it and proves the earlier FXM difference was output-inert.
    - **Price streamer copy — separate structural debt (not C10, not an accounting defect).** Outside `src/`, `scripts/price-streamer.ts` (the price-streaming service) still contains its own transaction ordering (FXM unlisted, so ranked last), its own `isCashTicker`, and a simplified holdings replay. The service uses them only to decide which tickers have shares above zero and so require live prices; it produces no accounting figure. It excludes `CASH.*` tickers, where FXM rows sit, so its FXM ordering has no effect. Consolidating it would be a separate change to a PROD-deployed service.
    - **`isCashTicker` — still OPEN (C10).** `isCashTicker` exists in three copies; only the `queries.ts` copy is case-sensitive. There is no effect on current data: DEV has no lowercase `cash.` ticker. Which behaviour to keep is a reserved decision (C10).

24. **CSV portfolio names were matched loosely (C18). FIXED 2026-09-24.** The import route matched a row's `portfolio` value against the user's own portfolios in three steps, taking the first hit: equal first 12 letters/digits (punctuation and spaces removed), then starts-with or contains in either direction, then the first-12 check again. A row could therefore go to the wrong portfolio without any warning. For example, `ISA` matched `ISA Account` (or `HGLD ISA STK`), and `Trading` matched `Trading 212`. Two portfolios sharing their first 12 letters/digits (such as `ZZ IMPORT TEST AAAAAA` and `ZZ IMPORT TEST BBBBBB`) were indistinguishable: a row naming the second exactly still went to whichever was found first. The IBKR files depended on this: they name `IBKR ISA STK`/`IBKR TRD STK`, while the portfolios are displayed as `IBKR ISA STK (U9407868)`/`IBKR TRD STK (U6842190)`, and those rows matched only through the starts-with fallback. Other users' portfolios were never reachable, because the query is scoped to the session user. **Approved fix:** a nullable `portfolios.import_name` column separates the name accepted from imports from the display name (migration `20260924130000_portfolio_import_name.sql`). Each portfolio's one effective import name is `import_name` when set, else `name`, matched trimmed, case-insensitive and in full (§12). The database enforces uniqueness of the effective import name per owner and rejects a blank `import_name`. An unmatched row is rejected through the existing rejected-row path with the unchanged wording, and an ambiguous one is rejected without choosing. Data: on DEV, the two IBKR portfolios were given `import_name` `IBKR ISA STK` and `IBKR TRD STK`; no other portfolio changed, so the existing IBKR, eToro and Trading 212 CSVs keep working. PROD needs the same migration and backfill before this code is deployed there. The change is write-time only: stored transactions are not rewritten. Asserted in `tests/import/portfolio-name-match.spec.ts`, `tests/import/import-route.characterisation.spec.ts` (the C18 describe block) and, for the database constraints, `tests/db/portfolio-import-name.check.sql` (local DEV only, always rolled back).

Characterisation tests pin CURRENT behaviour so that any change is deliberate and visible. A passing characterisation test, including every "KNOWN DEFECT" marker, does **not** mean the behaviour is correct or approved. An approved fix must update the affected test in the same commit, citing the decision.

### Defect ID cross-reference

The cleanup work uses C-IDs; this section uses item numbers. They map as follows:

| C-ID | §15 item | Note |
|---|---|---|
| C1 | 12 | Fixed 2026-09-24 |
| C2 | 3 | Manual Add/Edit; Edit resolved 2026-09-25 by removal (immutable transactions, safety-checked delete) |
| C3 | 11 | Fixed at import 2026-09-25; cash engine unchanged |
| C4 | 1 | Fixed by prevention at import 2026-09-25; engines unchanged; T12b deferred |
| C5 | 13 | Did not affect IBKR (checked) |
| C6 | 14 | Display only |
| C7 | 15 | Shares item with C11; fixed 2026-09-25 (engine) |
| C8 | 16 | Warning added and DEV data corrected 2026-09-25; reset unchanged |
| C9 | 17 | |
| C10 | 23 | Decision reserved |
| C11 | 15 | Fixed 2026-09-25 (engine); was the remaining qualification on native realised P&L |
| C12 | 18 | |
| C13 | 19 | Display only |
| C14 | — | §8 implementation observation; not a live defect (foreign key) |
| C15 | 20 | Fixed 2026-09-24 |
| C16 | 21 | Fixed 2026-09-24 |
| C17 | 22 | Fixed 2026-09-24 |
| C18 | 24 | Fixed 2026-09-24 |

### Effect on the IBKR reconciliation

None of items 12–23 changes the reconciled figures in the Validation statement.

- **Transaction counts, transfer state and cash.** These were compared against broker-derived figures and matched exactly: 458 transactions, 8 transfer records, every year-end cash checkpoint 2021–2026, final ISA cash £16,496.71 and TRD cash £1,366.63. A defect that misstated, dropped or blocked an IBKR row would have shown up in those checks. Items 12, 17, 18, 20, 21 and 22 therefore cannot have affected them unnoticed. Items 14 and 19 are display-only.
- **C5 (item 13).** C5 was checked read-only on 2026-09-24. None of the three matched IBKR transfers' source holdings had an earlier TIN, and their frozen parcels came from historical repair rather than import-time capture. PLTR, PYPL and POLB.L frozen native costs matched both the current import-time calculation for their actual histories and the live transfer-aware replay. Their historical-repair base costs also matched the live replay. C5 therefore did not affect the completed IBKR reconciliation. It remains a genuine latent defect for future chained transfers.
- **C11 (item 15): the remaining qualification (fixed 2026-09-25; the note below describes the reconciliation as it was run).** C11 biased *native* realised P&L (`realised_cost`, `realised_value`) on cross-currency SELLs that carry a fee. The reconciliation's cost/P&L comparison was against retained DEV engine output, which contains the same bias, not against independent broker cost. This qualification does **not** affect the reconciled transaction counts, transfer state or cash balances, nor the Definition B/base-currency figures (`base_total_cost`, `base_realised_*`), which are sourced from `cash_value` and do not use the implied rate.
- **C8 (item 16)** was not separately checked against the IBKR data. Like C11, it could affect only holdings cost/P&L, never the reconciled transaction counts, transfer state or cash, because cash does not depend on holdings replay.

---

## 16. Verification report

A second pass was performed comparing every material statement above against the implementation and the test suite.

**Files/functions read and traced (full-file reads unless noted):** `src/lib/queries.ts` (in full, 1211 lines — `TRANSACTION_TYPE_META`, `applyTransactionToHolding`, `applyTransactionToHoldingResolvingTransfers`, `calculateCashBalancesISA_GBP`, `calculateCashBalancesMulti`, `computeBalancePreview`, `getPortfoliosWithHoldingsAndCash`, `getAllHoldingsAndCashSummary`, `fetchAllTable`, `impliedFxFromSellRow`, `deriveAssetCostForTIN`); `src/lib/cashLeg.ts` (in full, current post-three-fix state); `src/lib/transferCostBasis.ts` (in full); `src/lib/transfers.ts` (in full); `src/lib/holdingsTransferIntegration.ts` (in full); `src/lib/transferImportIntegration.ts` (in full); `src/lib/definitionBDisplay.ts` (in full); `src/lib/portfolio-series-cash.ts` (in full); `src/lib/cash.ts` (in full); `src/lib/assetResolution.ts` (excerpt — resolution-order documentation header + `resolveImportTicker`); `src/app/api/import-transactions/route.ts` (in full); `src/app/transactions/page.tsx` (`handleCreate`, `handleSaveEdit`, the Add form's type `<select>`); `src/components/PerPortfolioTable.tsx`, `src/components/TotalHoldingsTable.tsx`, `src/app/mobile/MobilePortfolioView.tsx` (market-value/unrealised formulas only); live PostgreSQL schema for `transactions` and `transfers` (`\d`, plus `pg_get_functiondef` for `trg_transactions_mirror_settle_to_cash`).

**Tests reviewed:** every file under `tests/financial/`, `tests/import/`, and `tests/integration/` was listed and its `describe`/`it` structure inspected; `cash-leg.spec.ts`, `current-behaviour.positions.spec.ts`, `current-behaviour.cash.spec.ts`, `target-spec.pending.spec.ts`, and `reconciliation.spec.ts` were read in detail for the specific claims in §1, §2, §11, and §15.

**Tests executed:** `npx vitest run` (full suite) — **32 test files passed, 1 skipped (`target-spec.pending.spec.ts`, intentionally, containing the known FEE-on-security gap), 442 tests passed, 1 skipped, 4 todo, 0 failed.** No code was changed to achieve this result; it is the suite's pre-existing state, identical to the state confirmed earlier in this engagement after the PROD reconciliation completed.

**Places where implementation and tests disagree:** none found. Every claim traced to a specific test either matches that test's assertions exactly, or (§15 item 1) is explicitly self-documented in the test file itself as a known, deliberate gap rather than a silent disagreement.

**Calculations whose behaviour cannot be established with full confidence:**
- The exact interaction of `calculateCashBalancesISA_GBP`'s dead-code BAL sign divergence with any *hypothetical* future call site — moot while it has zero call sites, but flagged so a future reader does not assume it is equivalent to the live implementation if it is ever revived.
- Whether a genuine £0.01 presentation-vs-accounting discrepancy (§11) can actually occur in practice — a plausible mechanism was identified from the precision model, but no constructed example was built or run to confirm it, per this task's read-only/no-new-test-writing scope.
- The full behaviour of `getAllHoldingsAndCashSummary`'s Global P&L blending for a ticker that is genuinely mixed-currency across portfolios in the *user's actual data* — no such ticker exists in the current IBKR-only PROD dataset, so this path's real-world behaviour is proven only by unit tests with synthetic data (`definitionBActivation.spec.ts`), not by the PROD reconciliation.

**Technical debt discovered:** see §15 in full (11 items).

**git diff --stat and git status:**

```
$ git status
On branch legacy-baseline-2026-09-11
Your branch is up to date with 'origin/legacy-baseline-2026-09-11'.

Untracked files:
  (use "git add <file>..." to include in what will be committed)
	docs/ACCOUNTING.md

nothing added to commit but untracked files present (use "git add" to track)
```

The only repository change made in producing this document is the new, untracked file `docs/ACCOUNTING.md` itself. No tracked file was modified. This document has not been committed.

**PDF generation:** skipped. No PDF-capable tooling (`pandoc`, `wkhtmltopdf`, `weasyprint`, a headless Chromium/Chrome binary) is present on this DEV host, and no such package is already cached for `npx` to run without a fresh install. Per instruction, no package was installed and the development environment was not altered to produce one. `docs/ACCOUNTING.md` is the sole, authoritative deliverable; a PDF can be generated separately once appropriate tooling is available, from this file unchanged.

ACCOUNTING SPECIFICATION READY FOR REVIEW — NO ACCOUNTING CODE CHANGED

### Addendum — v1.1 (2026-09-24)

The verification report above is the original v1.0 record and is left unchanged. The v1.1 amendments are documentation only. They are based on Phase 0 characterisation testing, and no accounting behaviour, application code, schema, migration or data was changed.

**Tests added (test code only):**

| Commit | Files | What they pin |
|---|---|---|
| `bacafa3` | `tests/financial/cash-parity.spec.ts`, `known-defects.characterisation.spec.ts`, `ordering.characterisation.spec.ts` | Parity of the two live cash engines; known-defect markers C1, C3, C5, C9, C11, C12; import-side replay ordering |
| `c193105` | `tests/financial/fakeSupabase.ts`, `orchestration.portfolios.spec.ts`, `orchestration.global.spec.ts` | Direct tests of `getPortfoliosWithHoldingsAndCash` and `getAllHoldingsAndCashSummary` with an in-memory fake client |
| `7300c81` | `tests/import/importRouteHarness.ts`, `import-route.characterisation.spec.ts` | Confirm-stage row construction of the import route, with session, Supabase and network mocked |

**Test result at v1.1:** the non-integration suite (`npx vitest run tests/financial tests/import tests/lib tests/components`) gives **516 passed, 1 skipped, 4 todo, 0 failed**. The DEV-writing `tests/integration/*` specs were deliberately not run for this amendment.

**Read-only investigation:** C5 was checked against the three matched IBKR transfers on 2026-09-24, with no writes (see §15, "Effect on the IBKR reconciliation").

**Technical debt count at v1.1:** §15 now lists 23 items (items 1–11 unchanged; items 12–23 added).

**Later cleanup (2026-09-24):** Phase 1 Batch 1 (commit `a93c858`) removed confirmed dead code, including `calculateCashBalancesISA_GBP` and `src/lib/cash.ts`. Mentions of them in the v1.0 verification report above are historical and correct for that date. Phase 1 Batch 2 corrected stale source comments (§15 item 6), with no executable change.

**Phase 2 Batch 1 (2026-09-24):** introduced one shared transaction replay comparator, `compareTransactionsForReplay` (`src/lib/transactionOrdering.ts`). All three previous application callers — live holdings replay, import-time parcel capture and the chart replay — now use the live accounting ordering rule (the former `queries.ts` rule, unchanged). `tests/financial/ordering.characterisation.spec.ts` characterises the shared rule and proves that the previous FXM ordering difference in the two secondary paths was output-inert. A read-only DEV before/after equivalence check was byte-identical across all 17 compared sections (per-portfolio and Global holdings and cash at the current date and each year-end 2021–2025, import-time parcel capture, and chart share/cash replay). The non-integration suite is now 522 passed, 1 skipped, 4 todo.

These characterisation tests describe CURRENT behaviour, including known defects. They do not approve that behaviour.
