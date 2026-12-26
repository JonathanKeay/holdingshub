# Broker Ingestion — Agreed Design

| | |
|---|---|
| **Status** | Design approved 2026-12-16, subject to the decisions and safeguards recorded below. Phase 1 step 1 (shared foundation) complete 2026-12-16, on DEV only. Step 2 (IBKR manual import): batch 2a (adapter) accepted and complete 2026-12-16; batch 2b (adoption safeguards) accepted and complete 2026-12-16, on DEV only; batch 2c (server preview and confirm) accepted and complete 2026-12-17, with the report-coverage amendment, on DEV only; batch 2d (import page) accepted and complete 2026-12-17, with two amendments, on DEV only; batch 2e: baselines established, and historical adoption (428 keys) accepted and complete on DEV 2026-12-17 (§16). The native IBKR import now requires the account-numbered **HoldingsHub Export v2** report: ACCEPTED AND COMPLETE on DEV 2026-12-17 (Steps A–D, S3/S4 tests, browser acceptance; §16). **First genuine IBKR import** (report N1, 64 new transactions, assets EL and SNDK) completed, verified and reconciled on DEV 2026-12-17 (Steps 1–8 accepted); duplicate re-import test (Step 9) passed and accepted 2026-12-18. **The native IBKR importer (step 2) is ACCEPTED AND COMPLETE on DEV (2026-12-18)**; nothing from it is on PROD (§16). **Automated IBKR retrieval and ingestion** (delivery step 4, IBKR first): design accepted in principle 2026-12-18; Step 0 (read-only preparation), Step 1 (fetcher changes, Pushover sender) and Step 2 (control-report parser and automated reconciliation) accepted; Step 3 not started (§17). |
| **Scope** | Enhancement of the existing import subsystem (see `CLAUDE.md`, "Broker Ingestion Initiative"). Not an application redevelopment. |
| **Related** | `docs/ACCOUNTING.md` (accounting contract), `importers/powerquery/README.md` (current Power Query logic), `tools/broker-retrieval/README.md` (proven retrieval tools) |

This document records the agreed design. Each implementation step still needs explicit approval. Production changes are separately approved, step by step. Account identifiers, credentials and original reports never appear in this repository.

---

## 1. Principles

- **Broker adapters + one shared pipeline.** An adapter is a faithful TypeScript port of that broker's validated Power Query (IBKR v5c, T212 v4, eToro v1). It produces exactly the same 10-column rows the workbook produces today, plus a **source key** per row. Broker-specific rules (IBKR NetCash, FXM daily aggregation, T212 fee/total checks, eToro statement controls) stay inside the adapter. Shared code stays broker-neutral.
- **Reuse.** Everything after the adapter reuses the existing import route's logic unchanged:
  - validation
  - C3/C4/C15/C17/C18 rules
  - cash-leg resolution
  - row building
  - strictly increasing `created_at`
  - transfer recording
- **The accounting engine is not changed.**
- **Manual and automated imports use the same pipeline.** Automation only adds "retrieve the report on a schedule".
- **The 10-column CSV import and the Excel Power Query workbooks remain supported fallbacks.**
- A failed import must never:
  - silently lose transactions
  - duplicate entries
  - advance the successful import position
  - compromise existing portfolio data

## 2. Duplicate prevention — source keys

- **ID keys** are used where the broker supplies an ID: IBKR TradeID and corporate-action ActionID, T212 `ID`, eToro position ID.
- **Content keys** are used otherwise. They are the Power Query's existing content keys, built only from fields that do not change between reports:
  - IBKR cash rows exclude Description.
  - T212 no-ID rows exclude ISIN.
  - FXM is keyed by portfolio and date.
  - Each key carries an occurrence number within the report, so genuine identical transactions ("twins") stay distinct. Twins share a timestamp, and only complete days are imported (§5), so twins never split across reports.
- **The database enforces uniqueness** with a unique index on `(portfolio_id, source_key)`.
- **Hard stops:**
  - the same ID twice in one report
  - an existing key whose stored values differ (a conflicting broker record)
  - an ID already stored under a different portfolio (cross-account)
- **Near-duplicate guard:** a content-keyed row is held for review when the portfolio already has a different-key row with the same date, type, asset and amount.

## 3. Historical transactions without keys

- **Baseline.** Each broker portfolio has an `ingest_baseline`. This is the latest date on which HoldingsHub was **proven equal to the broker** (cash, and holdings where available), with the evidence recorded in the protected evidence store. It is set once at migration and never maintained by hand.
  - It is not the latest transaction or import date.
  - Baselines are re-proven on a DEV copy refreshed from PROD before migration (§12).
- **Two-way comparison** across each report's full period:

  | Outcome | Treatment |
  |---|---|
  | Report row matches exactly one existing unkeyed row, with equal counts | **Adopted**: the key is written onto the existing row (only `source_key`, only from empty to a value) |
  | Report row only, after the baseline | New: imported |
  | Report row only, on or before the baseline | **Review**: it contradicts the reconciliation and must be investigated |
  | HoldingsHub row only, within the report period | **Review**: for example the POLB award; acknowledged once |
  | Ambiguous or near match (e.g. the known T212 summer +1h date shift) | **Review**: never guessed |

- **Report rows before the baseline are never inserted automatically.** Nothing is excluded silently.
- **Adoption also protects the CSV fallback:** rows imported by CSV are adopted later instead of being duplicated.
- `ACCOUNTING.md` (§12, "Source keys", amended 2026-12-16) records that `source_key` is non-financial metadata. Transactions otherwise remain immutable apart from notes.

## 4. Account identity

| Broker | Rule |
|---|---|
| IBKR | **Native import: HoldingsHub Export v2 only** (since 2026-12-17). Each account's IBKR account number (in its BOA record and in every row) must equal a portfolio's `broker_account_ref` (`IBKR:U…`). A portfolio linked by anything other than an account number (such as an alias), an unknown or unlinked account (even one with only empty sections), or a linked account the report does not list is a hard stop. The original (alias-only) report is refused natively; it remains for the Excel/CSV fallback and the parity and dry-run tools. |
| T212 automated | Before retrieval, `GET /api/v0/equity/account/summary` (scope "account") must return the `id` stored in `broker_account_ref`. Otherwise it is a hard stop. |
| T212 manual | The file has no account identifier. You choose the account explicitly, and the cross-account ID guard applies. |
| eToro (deferred) | USD account guard, plus the same choose-and-guard rule using position IDs. |

**T212 probe (2026-12-16).** One read-only call to the account summary endpoint with the existing History-only ISA key returned **HTTP 403**, which matches the documented "scope missing" response. T212's documentation describes creating and deleting keys, but not editing permissions. New keys with **History + Account data** are approved in principle and will be created in the automation phase. Keys will **not** be restricted to the current public IP unless that IP is shown to be stable.

## 5. Coverage and completeness

**Each run records its covered period and where that evidence came from.**

| Source | Evidence |
|---|---|
| T212 automated | The requested `timeFrom`/`timeTo`, confirmed by the export list metadata |
| T212 manual | The app's file name (`from_YYYY-MM-DD_to_YYYY-MM-DD_…`), otherwise the period you enter. Rows outside it fail the run. |
| IBKR automated | The HoldingsHub Export v2 header, exactly as for a manual v2 import (`report_metadata`, verified), with a rolling "Last 365 Calendar Days" period. *(Amended 2026-12-18: the v2 header now states the period and generation time, so the separate **HoldingsHub Control** Flex query, retrieved in the same attempt, supplies only the reconciliation figures: cash per currency, FX balances with GBP cost basis, and open positions; §17.)* The original query and v2 are unchanged in content, so the Excel fallback keeps working. |
| IBKR manual | The HoldingsHub Export v2 header (BOF) states the period and the generation time. It is recorded as `report_metadata` (verified) after internal-consistency and completeness checks; nothing is entered by the user, and rows must fall inside it. This is not authentication of the uploaded file and not a financial reconciliation (both separate). Before v2, the user-stated period was recorded as `user_stated`. |
| eToro (deferred) | Statement Start Date, End Date and Date Created |

- **Complete days only.** Rows dated after the complete-through date are **deferred**, never dropped. They return in the next overlapping report.
- **FXM finality.** In the stored 2026 IBKR report, 2 of 265 Forex P/L rows were reported a day after they occurred. A day's FXM total is therefore imported only once the evidenced period extends at least one business day beyond it.
  - A later change to a stored FXM total is **held for review and never overwritten**.
  - No additive FXM adjustment behaviour will be introduced unless its accounting correctness is separately established.
- **Year boundaries and gaps.**
  - IBKR automation uses a rolling "Last 365 Calendar Days" period.
  - T212 windows start 30 days before the last successful complete-through date.
  - A run whose period starts after the day following the last successful complete-through date is held with a gap notice.
- **Successful import position.** Derived only from successful runs, so a failed run cannot advance it.
- **Requested, accepted and verified coverage are distinct** (amendment approved 2026-12-17).
  - The **verified position** counts only runs whose period comes from broker evidence of the reporting period (`broker_request`, `report_metadata`). Gaps are measured from it.
  - A user-stated period (`user_stated`), or a file name, is **accepted** for its own run but never verified. It never advances the verified position.
  - A manual report that starts after the verified position, where only earlier stated periods reach its start, is held (`coverage_unverified`). It proceeds only if the user explicitly confirms relying on those stated periods. The confirmation is part of the approved plan and is recorded on the run. Days beyond even the stated coverage are a real gap (`coverage_gap`), which no confirmation bridges.
  - An automated run without broker evidence of its period is refused (`coverage_not_verified`).
  - Transaction dates are never evidence of coverage. Each account's first and last activity in a report is shown and recorded for information only. Accounts can be dormant for months or years; the age of the last transaction, or an empty transaction set, never marks a report incomplete.
  - **Dormant accounts.** In a v2 report IBKR lists every account, an account without activity with five empty sections (count 0). That is broker evidence: recorded as `broker_evidenced`, no warning, no confirmation. A linked account the report does not list is refused (`account_missing`); a user "no activity" confirmation is no longer accepted (`confirmation_not_applicable`). (Before v2, the user confirmed a dormant account.) The eventual automated retrieval must establish each account's presence and period from broker evidence in the same way.
  - **IBKR's time zone.** The v2 generation time is US Eastern (America/New_York; daylight saving applied by the time-zone database; no summer sample yet, so the summer offset is an assumption). The period's end must be before today in that zone, the report must be generated after the period's last day, and not later than now.
  - **Overlap guidance (IBKR).** IBKR's period selector blocks weekend dates, and overnight-session trades carry a DateTime before their trade date. Start each report on or before the previous report's end date; the overlap is recognised as already imported.

## 6. Import integrity

- **Strict all-or-nothing for broker reports.** Every produced row must end in exactly one of these states: already imported, adopted, new, deferred, held for review, or acknowledged. Any rejected or skipped row blocks the whole commit.
  - The CSV path keeps today's behaviour.
- **One database transaction per commit** through a commit function. Any error rolls back everything:
  1. Take the owner's lock (one per owner; amended 2026-12-16, see §15), then row-lock any adoption targets.
  2. Re-check under the lock that:
     - no new key exists yet
     - every adoption target is still unkeyed and unchanged
     - no identical unkeyed row has appeared since the preview
  3. Write the adoptions (`source_key` only), insert the rows, and record the run as committed.
- **The financial logic stays in TypeScript.** The existing row-building code prepares every row, including `created_at`; the function only writes the prepared rows.
- **Concurrency covers native and legacy CSV imports.** Every insert into `transactions` takes the same per-owner lock, so a CSV import, a manual entry and a native commit for the same owner cannot interleave. Different owners never wait for each other. CSV confirm also re-checks its duplicate warnings (§9). If new warnings appeared since the preview that was acknowledged, it refuses and asks for a fresh preview.
- **Commit function security:**
  - it takes the owner's user id
  - it verifies that every target portfolio and every adoption target belongs to that owner
  - it runs with the caller's rights (no privilege elevation) and a fixed `search_path`
  - it is executable only by the server-side service role
  - it does not bypass the ownership and RLS boundaries
- **Transfers** stay a step after commit, as today, because recording a transfer uses the engine's replay.
  - The run becomes **complete** only when every security TIN/TOT it inserted is verified (by query) to have its transfer record. Otherwise it is **transfers pending**.
  - A retry resumes only the outstanding rows. It never re-runs the commit, so it cannot duplicate transactions.
  - The existing unique constraints on `transfers` prevent duplicate transfer records.
  - Automated runs containing new security transfers are never auto-confirmed.
- **Retries are idempotent.** A retry after a lost response finds the keys present and imports nothing. A run left "started" past a timeout is marked failed. It has no financial effect, because the commit is atomic.
- **The preview is re-checked at confirm.** Confirm recomputes the plan and refuses if it differs from the plan you approved.
- **Automated runs never create new assets.** Such runs are held for you.

## 7. Transaction ordering

Replay order is date, then `created_at`, then type priority. Stored dates have no time part. A late-arriving row therefore sorts last within its day.

- **Safe to append:**
  - cash-only types (DIV, INT, DEP, WIT, FEE, OTR, FXM)
  - holdings rows where every same-day row for that portfolio and asset is a BUY
- **Held for review, never auto-inserted:**
  - a holdings row (BUY, SELL, TIN, TOT, SPL) where, by the report's broker timestamps, an existing same-day row for the same portfolio and asset comes after it, and the day involves a SELL, TOT or SPL
  - a holdings row dated on or before an existing TOT of the same asset that already has a recorded transfer parcel
- The accounting engine is unchanged.

## 8. Report storage, reconciliation and notifications

- **Raw reports** go to protected filesystem storage: owner-only, written once, named by SHA-256, never overwritten.
  - DEV: the existing evidence store.
  - PROD: an equivalent protected folder. **Its backup must be verified before production deployment.**
  - The database stores only the path and SHA-256. Reprocessing re-checks the SHA-256 before parsing.
- **Reconciliation:**
  - Row accounting must balance.
  - Per-type counts and cash totals.
  - IBKR: total of daily FXM = Forex P/L total.
  - Read-back after commit.
  - **IBKR cash:** reconciled per account on a date, using the mixed-currency rule below (agreed 2026-12-17; replaces the earlier "ending cash to within 1p" wording, which does not hold for an account with foreign-currency cash).
  - **Mixed-currency reconciliation rule (agreed 2026-12-17).** HoldingsHub keeps a broker account's cash as one base-currency (GBP) figure. Foreign-currency movements are converted at the broker's rate on the day, and realised currency gains and losses arrive as FXM rows. Unrealised revaluation of foreign-currency cash is deliberately not recorded (ACCOUNTING.md §8, "Reconciling portfolio cash with a broker statement"). The rule therefore has four parts:
    1. **Currency balances.** Each currency balance on the broker statement equals the balance rebuilt from the broker's own reported movements, so no movement is missing.
    2. **Base-currency cash.** HoldingsHub's GBP cash equals, to the penny, the statement's GBP cash plus the statement's GBP cost basis of each foreign-currency balance (IBKR: "Forex Balances", cost basis in base currency).
    3. **Revaluation, separately.** The statement's base-currency ending cash exceeds the figure in part 2 by exactly the broker's reported unrealised currency gain (or falls short by its loss). This is checked, never compared directly with HoldingsHub cash.
    4. **Itemised reconciling items, never a tolerance.** Any difference must be traced to specific broker records. Each item is recorded with its amount, calculation method and broker references in the reconciliation evidence. No general tolerance, balancing transaction or adjustment is used. Approving one specific item does not permit unexplained differences of a similar size elsewhere.
    For a single-currency account this reduces to: statement ending cash equals HoldingsHub cash, to the penny.
    **IBKR standard revised (owner, 2026-12-23; see the end of §17):** broker-side cash balances (part 1) match to the penny or cent in their own currency and broker-side FX (part 3) to the penny in base currency; share quantities and transaction details stay exact; full unrounded differences are recorded; part 1 stays cumulative from the fixed anchor. Parts 2 and 4 are unchanged.
  - **T212 cash:** the account summary cash against HoldingsHub cash plus the cash effect of exported rows not yet imported. The summary's cash formula is undocumented, so it is proven during supervised runs; until then the check is warning-only.
  - A mismatch sends a notification and pauses automation for that account.
- **Notifications:**
  - Basic **Pushover** messages for: failed run, run held for review, reconciliation mismatch, transfers pending, and job crash (systemd OnFailure).
  - Messages contain no amounts or account identifiers.
  - Credentials are kept in an owner-only file.
  - An in-app banner shows a non-OK latest run or no successful run for 3 days. No dashboard.

## 9. Manual import experience and CSV fallback

- The import page offers **HoldingsHub CSV** (unchanged) or **Broker report**.
- The broker preview is the same for every broker:
  - identity
  - covered period
  - counts
  - new rows
  - review items with reasons
  - control totals
  - then the existing new-ticker confirmation
- Confirm is disabled while review items are open. A review item can be resolved by:
  - fixing a mapping and re-running
  - recording "handled manually" (remembered)
  - for pre-baseline rows, an explicit "import anyway"
- **CSV duplicate warnings** (preview only; which rows import is unchanged):
  - rows identical to an existing row
  - broker IDs in notes (`TID-`, `T212 ID`, `EOF…`, eToro `ID:`) already present in that portfolio
  - identical rows within the file (information only)
  - rows for a natively managed portfolio dated after its baseline
- **When there are warnings, Confirm needs a tick:** "I have reviewed N warnings".

## 10. Database changes (to be presented for approval before applying, even on DEV)

| Change | Why it is the minimum |
|---|---|
| `transactions.source_key` + unique index `(portfolio_id, source_key)` | Only a database constraint holds under retries and concurrency |
| `portfolios.broker_account_ref` | Identity lives in data, never in code. A prefix (`IBKR:`/`T212:`) also identifies the broker |
| `portfolios.ingest_baseline` | The verified boundary (§3) |
| `import_runs` | Per-attempt status, period and its evidence source, report path/SHA, counts, reconciliation. The only source for status, gaps, notifications and the import position |
| `import_acknowledgements` | Persistent "handled manually" decisions. Without it, such rows would block every future report |
| Commit function + per-owner insert lock | Atomicity and concurrency (§6) |

Instrument maps become broker-qualified `asset_aliases` rows (data only). A `transactions.import_run_id` column is Desirable, not Essential.

## 11. Delivery sequence

1. **Foundation** (DEV, synthetic tests only), in small batches:
   1. Move the import route's core into a shared function with no behaviour change. **Done** (`ce9a280`).
   2. Database migration (after approval). **Done on DEV** (`de1f71c`).
   3. Shared pipeline rules (§2, §3, §5–§7), in two parts:
      - 3a, planning rules: **accepted** 2026-12-16 (`src/lib/ingest/plan.ts`).
      - 3b, commit and run handling: **accepted** 2026-12-16, with one amendment (a deleted transfer row holds the run). Applied on DEV only (`src/lib/ingest/commit.ts`, migration `20261218090000`).
   4. Report storage: **accepted** 2026-12-16 (`src/lib/ingest/reportStore.ts`).
   5. CSV warnings and tick, with CSV confirm through `ingest_commit`: **accepted** 2026-12-16 (`d00502f`; scope and record in §15).
   6. ACCOUNTING.md amendment: **done** 2026-12-16 (§15).

   **The shared foundation is complete (2026-12-16), on DEV only.** Nothing from it is on PROD (§15, production prerequisites).
2. **IBKR manual import** (adapter, broker mode on the import page, adoption on refreshed DEV). Batch 2a (adapter) **accepted** 2026-12-16; batch 2b (adoption safeguards) **accepted** 2026-12-16; batch 2c **accepted** 2026-12-17; batch 2d (import page) **accepted** 2026-12-17; batch 2e (baselines and historical adoption) **accepted** 2026-12-17; HoldingsHub Export v2 **accepted** 2026-12-17; first genuine import **completed and reconciled** on DEV 2026-12-17; duplicate re-import test **passed** 2026-12-18. **Step 2 accepted and complete on DEV 2026-12-18** (§16); not on PROD.
3. **T212 manual import.**
4. **IBKR + T212 automation on DEV, supervised.** IBKR first: design accepted in principle 2026-12-18, Step 0 accepted (§17). Includes:
   - new T212 keys
   - the IBKR control query and rolling period
   - reconciliation
   - Pushover
5. **PROD rollout.** Each step separately approved; report-storage backup verified first.
6. **Auto-confirm of fully clean runs.** Separate approval.
   - Prerequisite (Essential): controlled resolution of held runs (§13) must be in place before any unattended production operation.
7. **eToro manual import.** Deferred. The shared architecture already accommodates it.

## 12. Validation evidence

- Existing characterisation and financial tests pass unchanged.
- Route-equivalence snapshots, recorded before any refactor, still match.
- Adapter parity: identical output to the workbook for the same report.
- Adoption dry runs: every in-period row adopted or explained.
- Idempotence: the same report twice gives 0 new rows. Overlapping reports give no duplicates.
- Failure cases (bad format, unknown type, wrong account, truncated, empty, failed retrieval) write nothing.
- Portfolio cash, holdings and realised figures are identical before and after adoption.
- Supervised automation runs.
- Tests use synthetic fixtures in Git. Real reports are used only from the evidence store.
- **DEV refresh from PROD:** a separate plan is to be prepared. Its execution needs separate approval. It is a prerequisite for historical migration and reconciliation testing.

## 13. Classification

**Essential:**
- everything in §2–§10
- automated IBKR and T212 retrieval (preview first, auto-confirm last)
- CSV and Excel fallbacks unchanged
- **controlled resolution of held runs** (recorded 2026-12-16, not yet implemented). A held run blocks further imports into its portfolios (§15, batch 3b). Before unattended production operation there must be a controlled, recorded way to review and release it, without editing the database by hand.

**Desirable** (separate approval):
- `transactions.import_run_id`
- inserting late rows at their correct position within a day
- excluding individual CSV rows
- external notification channels beyond Pushover
- IBKR TransactionID on cash and transfer rows (needs the workbook changed at the same time)
- keys for years before the baseline
- in-app instrument-map editing
- TypeScript retrieval in place of the proven Python fetchers

**Out of scope:**
- automated eToro retrieval
- accounting-engine, cash-leg or transaction-type changes
- additive FXM adjustments (unless separately established)
- repairs of known data issues
- HL ingestion
- automatic transfer linking
- edits or deletes through ingestion
- generic frameworks or configuration screens
- new infrastructure
- the privacy housekeeping item

## 14. Decision record (2026-12-16)

| Decision | Outcome |
|---|---|
| T212 account-summary probe | Approved and run: HTTP 403 with the current key |
| T212 Account data permission | Approved in principle. New keys in the automation phase. No IP restriction unless stability is established |
| IBKR control query + rolling period | Approved in principle. Configuration deferred to the automation phase |
| Pushover | Approved when the automation phase needs it |
| Filesystem report storage | Approved, subject to backup verification before PROD |
| CSV warning acknowledgement tick | Approved |
| DEV refresh from PROD | Preparing a plan is approved; execution is not |
| eToro | Development deferred |
| Database migration | First version trialled on DEV and rolled back. Amended version (per-owner lock, `created_at` required, adoption targets row-locked) approved, applied to DEV only and accepted 2026-12-16 (`de1f71c`). Not on PROD |
| Batch 1 (shared import function) | Accepted 2026-12-16 (`ce9a280`) |
| Batch 3 split into 3a (planning rules) and 3b (commit and run handling) | Approved 2026-12-16. 3a approved, implemented and accepted 2026-12-16, subject to two confirmations (broker-qualified keys; distinct IDs not held as near matches), both met. 3b approved 2026-12-16 as proposed, including a small DEV-only migration amendment, with three additional safeguards (§15). 3b accepted 2026-12-16 subject to one amendment, made: a transfer row deleted before its record is created holds the run for review. The additional database safeguards, fixture changes and repeated-confirm behaviour are approved. 3b fully accepted 2026-12-16 (`3e7f2de`) |
| Batch 4 (protected report storage) | Approved and accepted 2026-12-16, subject to confirming that an interrupted save cannot leave a partial report under its permanent name: confirmed by targeted tests, no code change needed. DEV storage-folder creation deferred until the native importer needs it |
| Batch 5 (CSV duplicate warnings, acknowledgement, confirm through `ingest_commit`) | Approved 2026-12-16 as proposed, including the optional `ingest_commit` amendment re-checking broker IDs under the owner lock, because future automated ingestion could overlap with manual CSV fallback imports. DEV database checks and the migration amendment approved, subject to a verified backup, a rolled-back trial and the established migration safeguards. Scope and conditions in §15. Also approved 2026-12-16, on DEV only: the four deliberate stale-plan refusals in `ingest_commit` use SQLSTATE `HH409` instead of `40001`, because the API layer retries `40001` automatically (§15). Applied to DEV and accepted 2026-12-16; not on PROD |
| Batch 6 (ACCOUNTING.md amendment) | Approved and completed 2026-12-16 (documentation only). The shared foundation is complete |
| Resolution of held runs | Recorded 2026-12-16 as an Essential requirement before unattended production operation (§13). Not implemented; needs its own approved batch |

## 15. Implementation record and outstanding requirements

**Phase 1, batch 1 (2026-12-16, `ce9a280`).** The CSV import logic moved into `src/lib/importTransactions.ts`. Before-and-after equivalence evidence was accepted.

**Phase 1, batch 2: first DEV trial (2026-12-16), rolled back.** The migration in §10 was applied to local DEV only, tested, and then removed using its rollback script. DEV data, columns and accounting results were verified byte-identical to before.

The tests confirmed:
- ownership enforcement and permissions
- source-key uniqueness and write-once behaviour
- all-or-nothing commits and stale-plan refusals
- identical date and numeric precision on both write paths (every existing transaction copied, plus edge cases)
- manual entry under the signed-in user's rights
- same-portfolio serialisation
- refusal of a concurrent duplicate key

Two defects were found, so the migration was not kept. The amendments below were approved on 2026-12-16:
1. **Deadlock exposure on the legacy CSV path.** The CSV import inserts all its rows in one statement, so the per-portfolio insert lock is taken in file order, not sorted order. Two overlapping multi-portfolio CSV imports, or one CSV import overlapping a native commit, can deadlock. Postgres then aborts one of them cleanly, with nothing written, but that import fails where it previously succeeded. Proposed amendment: one lock per owner instead of one per portfolio. Each transaction then takes only one lock, so a deadlock cannot occur.
2. **The commit function did not apply the `created_at` default.** A row without `created_at` was refused with a not-null error. CSV rows always supply it. Proposed amendment: require `created_at` on every row and refuse with a clear message, because ordering (§7) depends on it.

**Outstanding, for a later approved batch: the CSV preview-to-confirm window.** The insert lock alone does not stop a different write landing between a CSV preview and its confirm. To close the window, CSV confirm should write through the commit function. The commit function then re-checks, under the lock, the duplicate warnings that were acknowledged (§9) and refuses if they have changed. The rows written stay identical. The recorded database call in the equivalence snapshot will change, and that change will be explained when it happens.

**Phase 1, batch 2: amended migration applied to DEV (2026-12-16).** Both approved amendments are in place:
- one insert lock per owner
- `created_at` required by the commit function, with a clear error

The commit function also row-locks the transactions it adopts before checking them. This applies the same lock consistently: an edit or delete of an adoption target that is in progress is waited for, then seen, so the commit refuses instead of adopting a changed row.

Updates and deletes do not take the owner lock. They never create transactions, and the commit function locks the specific rows it adopts.

Verification on DEV:
- data, columns and accounting results are byte-identical before and after
- 56 single-session checks (`tests/db/broker-ingestion-foundation.check.sql`) pass
- 13 two-session scenarios (`tests/db/broker-ingestion-concurrency.check.sh`) pass, including:
  - both former deadlock cases, now completing
  - different owners not waiting for each other
  - an adoption refused during an edit or a delete
- an end-to-end check through the real local API found identical stored values on both write paths
- the standard test set passes 854

Known limit: a single statement that inserts rows for two different owners could still take two owner locks. No application path does this; the commit function and the CSV import are each scoped to one owner.

**Phase 1, batch 3a: approved scope (2026-12-16).** This is recorded here so that it does not depend on session history.
- **What it is.** A new broker-neutral module, `src/lib/ingest/plan.ts`, made only of calculation functions. It never writes to the database.
- **Input.** Report rows as the future adapters will produce them (the standard columns plus a source key and broker timestamp), the portfolio's existing transactions, its baseline, the report's covered period, and acknowledgements.
- **Output.** Every report row gets exactly one outcome: already imported, adopt, new, deferred, held for review (with a reason), acknowledged, or rejected. The plan also lists hard stops and has a fingerprint.
- **Out of scope:**
  - adapters, the import page and the CSV import path
  - database writes, migrations and the accounting engine
  - anything specific to one broker
  - all of 3b: calling `ingest_commit`, the import-run record, the "transfers pending" status and its resume, and marking runs left in progress as failed
- **Acceptance tests** (synthetic data only):
  - **Duplicates.** Twins stay distinct. The same ID twice in one report stops the run. An existing key with different values is a conflict. An ID already stored under another portfolio is stopped. A near-duplicate is held for review.
  - **Baseline comparison.** An exact single match is adopted. An ambiguous or near match goes to review. New rows after the baseline are imported. Report-only rows on or before the baseline go to review, and so do HoldingsHub-only rows within the period. Acknowledged rows are honoured. Every input row gets exactly one outcome.
  - **Coverage.** Rows after the complete-through date are deferred. Rows outside the stated period fail the run. A day's FX gain/loss total imports only after one more business day is covered. A changed FX total is held. A gap since the last complete-through date holds the run.
  - **Ordering.** Cash-only rows are appended. A same-day holdings row that would replay in the wrong order is held. A row on or before a recorded transfer is held.
  - **Idempotence.** The same report twice gives 0 new rows. Overlapping reports give no duplicates.
  - **Unchanged.** The standard test set, the CSV snapshots and the accounting results. No database changes.
- **Additional safeguards set at approval:**
  - Historical matching is one-to-one: two source rows never adopt the same existing transaction.
  - An exact historical match includes all financially relevant fields, not just date and amount.
  - Where timestamp or ordering evidence is insufficient, potentially order-sensitive transactions are held, not guessed.
  - The plan fingerprint is deterministic and detects relevant changes between preview and confirm.
- **Conditions of acceptance (2026-12-16):**
  - Source-key comparisons and cross-account checks are broker-qualified, so unrelated identifiers from different brokers cannot conflict.
  - Near-match detection does not hold legitimate transactions with distinct, trustworthy broker IDs merely because they share an asset, type and date.

**Phase 1, batch 3a: implementation (2026-12-16), accepted.** `src/lib/ingest/plan.ts` is a broker-neutral planner. It contains calculations only:
- no database, network, clock or randomness
- it never changes its inputs

It gives every report row exactly one outcome: already imported, adopt, new, deferred, review, acknowledged, or rejected. It also lists the HoldingsHub-side review items, hard stops and holds, and produces a plan fingerprint. Nothing calls it yet. The CSV path, the accounting engine and the database are unchanged.

Decisions made while implementing it, for review:
- **Exact match.** A match needs all 13 financially relevant stored columns to be equal: portfolio, asset, type, date, quantity, price, fee, cash value and currency, settle value and currency, FX rate, and split factor. Numbers are compared by value, so 1.5 equals "1.50". Notes are not compared. This is stricter than `ingest_commit`'s re-check, which uses 8 columns.
- **One-to-one adoption.** For each identical set of values, report rows and existing unkeyed rows are paired only when their counts are equal. Otherwise every row involved goes to review. No transaction can be adopted twice.
- **Stored key format** (broker-qualified at acceptance). The planner builds every key itself from the run's broker (`IBKR`, `T212` or `ETORO`): ID keys as `id:<broker>:<adapter key>`, content keys as `ct:<broker>:<adapter key>#<n>`. The same identifier from two brokers therefore cannot collide in the same-portfolio check or the cross-account check. A run without a recognised broker is a hard stop. The planner assigns the occurrence number `n`, ordering identical twins by their full content, so report order cannot change the numbering.
- **Acknowledging a HoldingsHub-only row** uses the key `existing:<transaction id>`.
- **Near match** (review): an unkeyed, unadopted existing row with the same asset and type, and either the same date, or one day apart with the same amount. The amount is the cash value for cash types, the split factor for SPL, and the quantity otherwise.
  - Distinct broker IDs are never held against each other: the near-duplicate guard against already-imported rows applies to content-keyed rows only.
  - An existing row acknowledged as HoldingsHub-only (handled manually) is excluded, so it cannot keep holding later broker rows (added at acceptance).
  - An unacknowledged unkeyed row may be a CSV copy of the same trade, so it still holds the row.
- **Ordering evidence.** An existing row's broker time is known only when this report contains it, as an already-imported or adopted row. A holdings row is held for review when its day involves a SELL, TOT or SPL for that asset and any of these is true:
  - it has no broker time
  - an existing same-day row has no broker time, or comes at the same time or later
  - another new same-day row has the same time, or no time
- **TIN/TOT on a cash ticker** are treated as holdings rows. This is the cautious choice.
- **FXM finality.** A business day is a weekday that is not a UK or US market holiday, using the existing holiday calendar. This can only make the wait longer.
- **Required inputs.** A portfolio without a baseline is a hard stop. Every portfolio transaction must be supplied, with plain `YYYY-MM-DD` dates; a timestamp is a hard stop.
- **Fingerprint.** SHA-256 of what the plan decides: each row's key, outcome, reason, financial values and notes, adoption targets and their expected values, insertion order, review items, holds, hard stops, covered period, baselines and import positions. It does not depend on the order of the input rows.
- **Not included:** "import anyway" for pre-baseline rows. It belongs with the import-page work (§9).

Verification: 87 planner tests (`tests/ingest/plan.spec.ts`; 76 at first submission, plus 11 added for the acceptance conditions) cover:
- every 3a acceptance test
- the extra safeguards (one-to-one matching, all-field matching, holding a row when ordering evidence is missing, deterministic fingerprint)
- the planner never changing its input

Deliberately broken versions of the safeguards were each caught by a test. The standard test set passes 941 (854 before, plus 87), with the CSV equivalence snapshots unchanged. The type check passes.

**Phase 1, batch 3b: approved scope (2026-12-16).** Recorded here so that it does not depend on session history.
- **What it is.** The shared commit mechanism and run handling, in a new server-only module, `src/lib/ingest/commit.ts`. It is a library: no route, page, adapter or scheduler calls it yet.
  - `loadPlanContext` reads what the planner needs for the run's portfolios: transactions, baselines, acknowledgements, keys held in the owner's other portfolios, and the import position. It refuses any portfolio the user does not own.
  - `confirmIngest` performs a confirm:
    1. It records the run. The run id is issued at preview and sent back with confirm, so a repeated confirm acts on the same run and never starts a second one.
    2. It works the plan out again from current data. It refuses, marking the run failed and writing nothing, unless the plan is ready and has exactly the approved fingerprint.
    3. It gives each row its own `created_at` in plan order (the CSV import's rule: 1 ms apart), then calls `ingest_commit` with the run id.
    4. It records transfers with the existing `processImportedTransfers`. It then checks by query that every inserted security TIN/TOT has a transfer record: if so the run is complete, otherwise transfers pending.
  - `resumeTransfers` handles only the transfer records still missing, using the existing `filterAlreadyLinkedTransactionIds`. It never calls `ingest_commit` again.
  - `importPositions` gives the latest complete-through date, from successful runs only.
- **Lost responses and abandoned runs, one mechanism.** The run is marked failed only if it is still `started`.
  - `ingest_commit` locks the run row before anything else. A commit in flight therefore either finishes first, in which case the update then changes nothing, or is refused afterwards with nothing written.
  - Runs left `started` for more than 10 minutes are marked failed (`abandoned`) at the start of each confirm. No scheduler is needed.
- **Migration amendment, DEV only** (`20261218090000_ingest_commit_run_binding.sql`). `ingest_commit` records, in the same transaction as the commit, the ids of the security TIN/TOT rows it inserted (`import_runs.transfer_transaction_ids`). Transfers can therefore be resumed from the run record alone, even when the commit's reply was lost.
- **Out of scope:** broker adapters, UI and routes, report storage, scheduling, notifications, CSV confirm through `ingest_commit`, CSV behaviour, and production.
- **Additional safeguards set at approval:**
  - When recovering from a lost database response, the persisted run status is explicitly read back before proceeding. An unchanged conditional update is never taken to mean success.
  - The run id is bound to the correct owner, report and approved plan, both on confirm and on resume.
  - Only validated, complete report coverage may advance the successful import position, `nothing_new` runs included.
- **Acceptance tests:**
  - **Unit tests, with a fake database:**
    - status transitions
    - a fingerprint mismatch refuses
    - a held or blocked plan refuses
    - only complete and nothing_new runs move the import position
  - **DEV database checks** (synthetic owners, nothing left behind):
    - commit, reply lost, recover: 0 duplicates and the run found committed
    - the same run id confirmed twice: one insert
    - two run ids for one plan: the second is refused and nothing is written
    - a run marked failed while its commit is in flight (two sessions): the outcome is consistent
    - a failed transfer write, then resume: each transfer recorded exactly once
    - a crash before transfers, then resume from the run record alone
    - failed and abandoned runs leave the import position unchanged
    - the same report twice gives `nothing_new`
  - **Regression:**
    - the standard test set
    - the Batch 2 foundation (56) and concurrency (13) checks
    - DEV data and accounting results the same before and after
    - the scratch-copy build
  - The DB checks run only with approval for that run. Approved 2026-12-16, with verified backup coverage and no persistent test data.

**Phase 1, batch 3b: implementation (2026-12-16), on DEV, accepted with one amendment.**

Decisions made while implementing it, for review:
- **Two additions to the migration amendment, following the safeguards above:**
  - `ingest_commit` refuses rows or adoption targets outside the run's `portfolio_ids`. This binds the run at database level.
  - A new check, `import_runs_success_needs_coverage`, refuses a successful status (committed, transfers pending, complete, nothing new) unless the run has a recorded, consistent covered period, a coverage source and a plan fingerprint.
  - Both apply only to native runs; the CSV path does not use runs.
  - The Batch 2 SQL check fixtures were updated so their three test runs name their portfolio and period. The checks themselves are unchanged.
- **Lock order.** `ingest_commit` always locks the run row first, then the owner. The status update at the end also requires `status = 'started'` (defence in depth).
- **Recovery protocol.**
  - Any error or missing reply from `ingest_commit` leads to: started → failed (conditional), then an explicit read of the run.
  - Only a read showing committed, transfers pending, complete or nothing new carries on to transfers.
  - If the run cannot be read, the outcome is `unknown` and nothing more is done. A retry with the same run id resolves it later.
- **Run binding.** The run must match on owner, broker, origin, portfolios, report SHA-256, covered period, coverage source and approved fingerprint. A run id reused with any difference is refused and left untouched. Resume must match on owner, report SHA-256 and fingerprint.
- **Repeated confirms.**
  - A run that is still `started` and younger than the timeout returns `in_progress` and is not touched, so a double-click cannot fail the first request's commit.
  - Finished runs return their stored outcome.
  - Committed and transfers-pending runs carry on to transfers.
- **Duplicate re-check.** For each new row, the confirm passes `ingest_commit` the number of stored rows identical on its 8 comparison columns. Any change between reading the data and the commit is refused under the lock.
- **Import position.** It is the latest complete-through date of complete or nothing_new runs that include the portfolio and pass the same coverage rule, checked again in TypeScript. Committed and transfers-pending runs do not count until they are complete. The verified position counts only broker-evidenced runs (§5, amendment 2026-12-17).
- **Transfer rows deleted before their record is created** (acceptance amendment, 2026-12-16). Such a run is **held for review** (`held`, `transfer_row_deleted`, with a clear message), never completed automatically.
  - Transfer records are still created for its other rows.
  - A held run does not advance the import position.
  - A retry of the run, by confirm or by resume, leaves it held and never commits again.
  - A new run for any of its portfolios is refused (`portfolio_held`) while the hold stands, so the deleted transaction cannot be silently re-created.
  - There is no resolution interface in this batch.

Verification on DEV (2026-12-16):
- **Backup.** `~/holdingshub-evidence/backups/dev-pre-batch3b-*.dump`, SHA-256 recorded. It was restored into a scratch database and compared table by table (identical).
- **Rollback.** A script restoring the previous function definition is kept in `~/holdingshub-evidence/migrations/batch3b/`.
- **Unit tests.** 38 tests in `tests/ingest/commit.spec.ts`. Eleven deliberately broken versions of the safeguards were each caught.
- **DEV database checks.** `tests/db/broker-ingestion-runs.check.ts` passes all 27 checks. They cover every DEV check listed above, plus:
  - a deleted transfer row: held, no position, no re-creation
  - the database rules of the amendment
  - the real BUY/TOT/TIN transfer recording
  - leaving nothing behind
- **Run-lock race.** One check covers a run marked failed while its commit is still waiting for the owner lock. A version of `ingest_commit` without the run lock, applied to DEV temporarily, was caught by that check. Even that version stayed safe: its late commit was refused with nothing written. The function was then restored and verified identical.
- **Batch 2 checks.** The foundation checks (56), concurrency checks (13) and C18 checks pass on the amended function.
- **Standard test set.** 979 pass (941 before, plus 38). The CSV path and its equivalence snapshots are unchanged. The type check passes, and the scratch-copy build passes with only the existing warnings.
- **DEV before and after.** Data fingerprints and accounting results are identical before the migration and after all tests. No synthetic users, portfolios or assets remain.

**Phase 1, batch 4: protected report storage (2026-12-16), on DEV, accepted.**
- **What it is.** A server-only module, `src/lib/ingest/reportStore.ts`. It is a library: no route, page, adapter or scheduler calls it yet. No database change; `commit.ts` and the CSV path are unchanged. It reuses the proven retrieval tools' pattern (owner-only folder, exclusive create, read-only 0400 file) and the existing `import_runs.report_path` and `report_sha256` columns.
  - `storeReport` saves a report once, named by its SHA-256. Storing the same report again writes nothing and re-verifies the stored copy.
  - `readStoredReport` returns a stored report for (re)processing only if its bytes still hash to the recorded SHA-256, and only if the recorded path is that report's own location.
- **Safeguards:**
  - The store folder must be set explicitly (`HOLDINGSHUB_REPORT_STORE`, an absolute path). It must already exist and be a real folder (not a link) owned by the server's user, with no access for anyone else. It is never created by the code.
  - Write once. The report goes to a private temporary file, is flushed to disk and made read-only, then hard-linked into place. Linking never replaces an existing file. Concurrent stores of the same report give one file.
  - Every write is read back and checked before success is reported.
  - An interrupted save never leaves a partial report under its permanent name: that name appears only once the complete, read-only file is linked into place. A failed save removes its temporary file. A process killed mid-save can leave only a `.tmp-…` file, which never blocks or affects a retry.
  - A stored entry is accepted only as a plain, owner-only, read-only file whose bytes match its name. Anything else is refused and left as found, never repaired or replaced.
  - File names come only from the SHA-256, so no caller-supplied name or path reaches the filesystem. The original file name belongs in `import_runs.report_filename`.
  - Empty reports, and reports over 50 MiB, are refused.
- **Not included:** calling it from confirm or from an import route, choosing and creating the DEV store folder, and the PROD folder and its backup verification (§8, before production deployment).

Verification on DEV (2026-12-16):
- **Unit tests.** 24 tests in `tests/ingest/reportStore.spec.ts`, using synthetic bytes in a fresh temporary folder. Fourteen of fifteen deliberately broken versions of the safeguards were each caught. The fifteenth removed only the file-link check, which the mode check and the no-follow open also cover; removing all three together was caught. Three tests added at acceptance cover interrupted saves (a failure before linking, a failure part-way through writing, and a temporary file left by a killed process), each followed by a successful retry. A version writing straight to the permanent name was caught.
- **Standard test set.** 1003 pass (979 before, plus 24). The type check passes, and the scratch-copy build passes.
- No database, DEV data or evidence-store change.

**Phase 1, batch 5: approved scope (2026-12-16).** Recorded here so that it does not depend on session history.
- **What it is.** Duplicate warnings and their acknowledgement in the existing CSV import (§9), and CSV confirm writing through `ingest_commit`. This closes the preview-to-confirm window described above. Which rows import is unchanged: nothing is excluded automatically.
- **Server (`src/lib/importTransactions.ts`):**
  - The confirm stage's row-building moves, unchanged, into one function used by both preview and confirm, so preview compares exactly the values confirm would store.
  - **Preview warnings**, against the owner's own portfolios only:
    - *Identical row:* an existing row with the same portfolio, asset, type, date, quantity, price, fee and cash value (the 8 columns `ingest_commit` re-checks; notes ignored).
    - *Broker ID already present:* the same portfolio already holds the same broker ID with the same transaction type. IDs are the workbooks' note tokens `TID-<digits>` (IBKR), `T212 ID <id>`, `EOF<digits>` and `ID:<digits>` (eToro), matched as whole tokens. Empty IDs are ignored. The type is included because an eToro opening and closing trade share one position ID.
    - *Identical rows within the file:* information only, no acknowledgement needed. Genuine identical transactions import as today.
    - *After baseline:* the row's portfolio has an `ingest_baseline` and the row is dated after it.
  - Preview returns the warnings and a **warning fingerprint**: SHA-256 of the file's bytes and the sorted warnings. It is returned even when there are no warnings.
  - **Confirm:**
    1. Validate as today.
    2. Recompute the warnings from current data. Refuse (409) unless they match the fingerprint sent back, and refuse (400) if there are warnings and they were not acknowledged. This happens before any write, including new-asset creation.
    3. Create new assets, build the rows and resolve cash legs as today.
    4. Write through `ingest_commit`, without a run or source key, passing each row's identical-row count and its broker-ID match counts. Under the owner lock the database refuses if any count has changed.
    5. Record transfers exactly as today, from the rows `ingest_commit` returns.
- **Database amendment (DEV only):** `ingest_commit` gains an optional parameter that re-checks, under the owner lock, the number of rows in a portfolio with a given broker-ID token and type. Left out, the function behaves exactly as before.
- **Import page (minimum):** a warnings list; a tick box "I have reviewed N warnings" that enables Confirm; the fingerprint sent with confirm; a "preview again" message on a stale refusal.
- **Unchanged:** the 10-column CSV format and headers, the Excel workbook outputs, C1/C3/C4/C15/C16/C17/C18, new-ticker confirmation and the 20-lookup cap, cash-leg rules, `created_at` ordering, transfer recording and the accounting engine.
- **Conditions set at approval:**
  - Broker-ID matching uses exact token boundaries and qualified identifiers.
  - The additional database checks are restricted to the authorised owner's portfolios.
  - A stale confirmation is refused even if the preview had no warnings.
  - Genuine identical transactions keep today's behaviour.
  - Acknowledged duplicate warnings remain permissible through the CSV fallback.
  - A rejected database commit inserts no transactions. Existing non-financial side effects, such as assets created earlier in the same confirm, are documented, not described as "nothing written".
- **Acceptance tests** (synthetic data only):
  - **Existing CSV behaviour:** characterisation and other import tests pass; in the equivalence snapshots every change is explained and the rows written are identical; the shared row builder gives the same rows as before.
  - **Duplicate warnings:** each kind detected; notes-only differences still warn as identical; empty IDs ignored; the same ID with a different type does not warn; `TID-123` does not match `TID-1234`; other owners' portfolios never consulted; twins in a file both import.
  - **Acknowledgement:** warnings without acknowledgement refused (400); a wrong or old fingerprint, or a different file, refused (409); no write in either case.
  - **Stale confirmation:** an identical row or a same-ID row added between preview and confirm is refused at the confirm re-check, and one added after that re-check is refused by the database under the lock, with no transactions written.
  - **Concurrency (DEV database checks):** racing CSV confirms of the same row give one insert; a CSV confirm and a native commit for one owner run one after the other; different owners do not wait; the Batch 2 (56 + 13) and Batch 3b (27) checks still pass; a same-ID row with different values inserted in the gap is refused.
  - **New assets:** created only after the warning check passes; the cap, manual currency and retry flow unchanged.
  - **Transfers:** security TIN/TOT rows written through `ingest_commit` get their pending transfer records as today; CASH.* excluded; a transfer-recording failure is reported without undoing transactions, as today.
  - **Financial regression:** the standard test set and type check pass; an end-to-end import through the real local API stores rows identical to the old path; DEV cash, holdings and realised figures identical before and after; the scratch-copy build passes.
- **Out of scope:** excluding individual CSV rows, broker adapters and broker mode on the import page, held-run resolution, and production.

**Phase 1, batch 5: implementation (2026-12-16), on DEV, accepted.**
- **Server.** New broker-neutral module `src/lib/csvDuplicateWarnings.ts`: token extraction, identical-row and broker-ID indexes, the warnings, the fingerprint and the counts sent to `ingest_commit`. In `src/lib/importTransactions.ts`, the confirm stage's row building moved unchanged into `buildFinalRows`, used by preview and confirm. Existing rows are read only for the portfolios named in the file and owned by the user, paged past the 1000-row limit. If they cannot be read, preview and confirm both refuse ("fail closed").
- **Confirm responses.** No fingerprint: 400 `preview_required`. Warnings not acknowledged: 400 `warnings_not_acknowledged`. Fingerprint differs from current data or the file: 409 `stale_preview`. All three happen before any asset is created or any row written. A database refusal under the lock is also 409 `stale_preview` ("No transactions were imported…"). If new assets were confirmed in that attempt, the response says they were created before the check and remain. Any other database error, including a genuine serialization failure (`40001`), keeps the existing "Insert failed" 500.
- **Rows returned past 1000.** `ingest_commit` called through the API returns at most 1000 rows. When fewer come back than were written, the written rows are read back exactly (same `created_at`, portfolio, asset, type, date and quantity, one match each) for transfer recording. Any ambiguity is reported as a transfer-recording error, as today, without guessing and without undoing transactions.
- **Import page.** A "Possible duplicates" count, the warnings list (row, portfolio, message), the identical-rows-in-file note, the "I have reviewed N warnings" tick box that enables Confirm when there are warnings, the fingerprint and acknowledgement sent with confirm, and the preview cleared on a stale refusal. Nothing else changed.
- **Migration `20261219090000_ingest_commit_broker_id_recheck`.** `ingest_commit` gains its last parameter, `p_expected_id_matches` (portfolio, type, token, count). Tokens are validated against the four qualified formats and counted with the same whole-token rule as the application. The portfolios named join the ownership check, so another owner's portfolio is refused even with no rows. Left out, the function behaves as before.
- **Stale-plan error code (`HH409`).** The trial showed that through the API a `40001` refusal is retried automatically by PostgREST until its 60-second gateway timeout. The user then saw "upstream server is timing out", and in principle a retry could have succeeded after the caller had been told it failed. The four deliberate stale-plan refusals now use `HH409`; their conditions and messages are unchanged and genuine serialization failures keep `40001`. The native path (`commit.ts`) needed no change: it records the code on the failed run as before, now `HH409`. The Batch 2 check expectations and the native unit-test mocks were updated to match.
- **Applied to DEV** with the established safeguards: a verified backup (restored into a scratch database, all 10 tables identical), the first version trialled then rolled back (function identical to before, data and accounting identical), and the amended version applied, rolled back and re-applied, each step verified. The rollback script, the previous function and both migration versions are in the evidence store. Not on PROD.
- **PROD prerequisite (database migrations).** This code must not be deployed to PROD until these DEV migrations have each been approved for, applied to and verified on PROD, in order:
  1. `20261217090000` (Batch 2 foundation, including `portfolios.ingest_baseline`)
  2. `20261218090000` (Batch 3b run binding)
  3. `20261219090000` (Batch 5 broker-ID re-check and `HH409`)

  The import route reads `ingest_baseline` and calls the six-parameter `ingest_commit`. Without these migrations, every CSV preview and confirm would fail. None of them is on PROD.

Verification on DEV (2026-12-16):
- **Unit and route tests.** 37 new tests: 17 for the warnings module and 20 for the route, covering warnings, acknowledgement, stale refusals, new assets, transfers and the read-back. All 1040 pass (1003 before, plus 37). The type check passes.
- **Existing behaviour.** All 87 characterisation tests pass, with one expectation naming the extra `ingest_baseline` column. Every equivalence-snapshot change is explained, and the rows written are identical in every scenario. The one changed response: a failure to read FX rates is now the duplicate-check "Nothing was imported. Please retry." 500, instead of the generic server error.
- **Deliberately broken safeguards.** All 17 versions were caught. One, broker-ID matching that ignores the transaction type, first survived and was caught after adding the reverse-direction test.
- **DEV database checks** (`tests/db/broker-ingestion-csv.check.ts`, 35 checks) all pass. They cover:
  - token-rule parity with the application, malformed input and other owners' portfolios
  - stale counts and the legacy call
  - stored rows identical to the former direct insert
  - re-preview warnings, acknowledgement and acknowledged duplicates
  - stale-after-preview refusal
  - gap refusals under the lock for an identical row and for a same-ID row, plus a control showing that the same-ID row would otherwise import
  - racing confirms, owner-lock waiting and different owners not waiting
  - transfers, and a 1001-row import
  - through the real local API: a CSV import identical to the library path, a repeated confirm refused, and other owners not matched
  - a refusal under the lock for both CSV and native imports, answered within 1.5 s of the lock being released, with no automatic retry, the preview-again response, and no transactions written
  - after the cause was undone, the refused request never succeeded, and a repeated native run returned its stored failure
- **Earlier database checks.** Batch 2 foundation (56), concurrency (13), Batch 3b runs (27) and C18 all pass on the amended function.
- **DEV before and after.** Data fingerprints and accounting results are identical before the migration and after all tests. No synthetic users, portfolios, assets, runs or transactions remain.
- **Build.** The scratch-copy build passes with only the existing Supabase/Edge Runtime warnings. Lint reports 12 more `any`-type findings in the import route, from moving existing code into functions in the file's existing style; the build ignores lint, as before.
- **Recorded lint warnings.** `src/lib/importTransactions.ts` has 29 lint findings: 28 `no-explicit-any` and 1 `prefer-const`. The committed Batch 4 version had 17. The 12 new ones are all `no-explicit-any`, on the helper functions the existing preview and confirm code moved into. `src/app/import/page.tsx` is unchanged at 3, and `src/lib/csvDuplicateWarnings.ts` has none. They are style findings, not defects, and the build is configured to ignore lint (`next.config` `ignoreDuringBuilds`). Tightening them is a possible later clean-up, not part of this batch.
- **Accepted** 2026-12-16.

**Phase 1, batch 6: ACCOUNTING.md amendment (2026-12-16), documentation only.**
- `docs/ACCOUNTING.md` §12 gains "Source keys", which records the agreed behaviour:
  - Source keys are non-financial metadata that no calculation reads.
  - A key is assigned on import, or to an existing unkeyed row only by verified historical matching (adoption: all financial fields equal, one-to-one, re-checked under lock at commit).
  - Once assigned, a key cannot be changed or removed (database trigger).
  - Adoption changes no financial value or accounting result.
- The status row, the immutability decision (§15 item 3), importer item 6 and the traceability table (§13) refer to it. No existing accounting rule or immutability requirement was changed, and no code, schema or data was changed.
- **Finding recorded for PROD (read-only check before the first adoption).** The existing `mirror_settle_to_cash` trigger runs on every update of a BUY/SELL row and fills an empty `cash_value`/`cash_ccy` from the settlement values. Adoption is an update, so it would fire on such a row. On DEV no row is in that state (0 of 437 BUY/SELL rows, 2026-12-16), so adoption changes nothing there. The same read-only check must pass on PROD before adoption is used there. If it does not, those rows need a separately approved decision.

**Shared foundation: complete (2026-12-16), on DEV only.** Steps 1.1–1.6 are accepted: `ce9a280`, `de1f71c`, `aba4436`/`ff54ec2`, `3e7f2de`, `2bd2196`, `d00502f` and this amendment.

**Production prerequisites, before any of it reaches PROD** (each needs its own approval):
1. Four migrations, applied in this order and each verified:
   1. `20261217090000_broker_ingestion_foundation` (batch 2)
   2. `20261218090000_ingest_commit_run_binding` (batch 3b)
   3. `20261219090000_ingest_commit_broker_id_recheck` (batch 5)
   4. `20261220090000_ingest_commit_adoption_full_row_check` (step 2, batch 2b)
2. The report-storage folder and its backup verification (§8).
3. The read-only `mirror_settle_to_cash` check above, before the first adoption.

**Still outstanding:**
- Held-run resolution remains Essential before unattended PROD operation (§13).
- Step 2 (IBKR manual import): plan accepted 2026-12-16, each batch separately approved. Batches 2a, 2b, 2c and 2d accepted and complete; batch 2e is next and needs its own approval (§16).

## 16. Step 2: native IBKR import

**Plan accepted 2026-12-16**, subject to individual batch approvals:
- **2a:** the adapter (code only).
- **2b:** adoption safeguards. Both the database before-and-after check and the planner check.
- **2c:** server preview and confirm.
- **2d:** the import page.
- **2e:** DEV verification.

**Decisions:**
- Current DEV data for development and initial testing. A separately approved refresh from PROD for the final representative reconciliation.
- No rounding tolerances. Existing Power Query and accounting behaviour preserved; suspected defects reported separately.
- The ISA-only report is a test fixture only. It is never accepted as a complete combined report.
- No baselines without supporting evidence.

**Batch 2a: IBKR adapter (approved 2026-12-16; ACCEPTED AND COMPLETE 2026-12-16, including the documented limitations).**
- `src/lib/ingest/adapters/ibkr.ts` is a TypeScript port of the v5c workbook.
- `tools/ibkr-parity/` holds the comparison tools.
- Acceptance requires parity with the real Excel output.

**Reference evidence** (protected store; account identifiers are never in Git):
- **2026:** the combined report `3fbff4c1ae8f`, a working copy of the workbook `c2eae1be4cf9` (queries identical to v5c apart from the source folder) and its CSV `bb91b097b99d`.
- **Edge cases:** synthetic report `c508fc3f8dba`, workbook `6750fba9af69` and CSV `3180e2eda267`. A save with narrow columns was byte-identical.

**2026 result: parity.**
- All 163 rows are identical to Excel's text in all 10 fields.
- The order is identical outside ties.
- The 815 calculated values equal the workbook's stored values exactly.
- DEV's 104 stored 2026 IBKR rows match Excel's text: 104 of 104. Full-precision values would match only 70.

**2025 result: parity.**
- **Evidence:** your archived 2025 report `b263e0aaa311`, its workbook `b85dbdf3360a` (queries identical to v5c) and its CSV `c22d6f234de1`.
- **Comparison:** all 180 rows are identical to Excel's text in all 10 fields. The order is identical outside 15 tie groups. All 54 FXM days are identical.
- **The OTLY reverse split** (IBKR TRD, ActionID key) has the same split factor and notes as DEV's stored row.
- **The rename:** three ADR-fee rows are renamed from OTLY.OLD to OTLY, and their notes keep the raw symbol. Two of them are genuinely identical; they stay two rows with one content key, numbered by the planner.
- **Transfers:** the three ISA_UK incoming transfers (POLB, PLTR, PYPL) are identical to Excel's output.
- **Against DEV's 180 stored 2025 IBKR rows:**
  - 177 match exactly on portfolio, date, type, ticker, quantity, price, fee and cash value (split factor for the split)
  - all 180 notes match
  - the 3 that differ are the transfers. DEV stores their blank cash value as 0, from before the C15 fix (2026-09-24); today's import stores it as blank. POLB resolves to the existing asset POLB.L through the import's established `.L` suffix matching.

**Carried into batch 2c** (not changed in 2a):
- Native rows go through the same validation and `buildFinalRows` as the CSV import, so stored values follow today's rules.
- Historical rows stored under earlier import rules, such as the three transfers above, will not match on every field. They will go to review, never be adopted by guesswork. Batch 2c's adoption dry run must list every such row, and their handling needs a separately approved decision.
- Whether IBKR reuses one ActionID across both accounts is still unknown: the 2025 split was in one account only. If it happens, the cross-account ID guard stops the run.

**Excel number text (approved 2026-12-16).** Excel's General format, as saved to CSV:
1. The value is rounded to 15 significant digits.
2. It is shortened to at most 11 characters, not counting a minus sign.
3. Exactly half-way values round up, away from zero.
4. Ordinary notation is used up to 11 integer digits.

The rule is applied only where the evidence proves it:
- shortening with 0 to 7 integer digits, or up to 3 zeros after the decimal point
- written in full up to 6 zeros after the decimal point

Everything Excel writes in scientific notation, and everything unproven, stops the report with `IBKR.UnsupportedValue`. The message names:
- the row and the field
- the value and the reason
- the fallback: the Excel workbook and the CSV import

Text.From in split notes is proven only for 0, and for 0.0001 ≤ |n| < 10^15 with at most 15 significant digits.

**Order of tied rows (approved 2026-12-16).**
- Power Query keeps no fixed order for rows that tie on date/time and portfolio: in 2026, 13 of 31 tied pairs were swapped.
- The adapter keeps the source report's order. Parity accepts differences only within genuine ties.
- `tests/ingest/tie-order-accounting.spec.ts` replayed 20,000 cases through the engine. Tied BUYs, or tied SELLs, of one asset leave shares identical, with money figures within one engine rounding unit (0.000001). The planner holds tied SELLs, and a BUY with a SELL at the same time, for review.
- Adoption never changes existing order.

**Known limitations, to be reviewed if they occur in a genuine broker report** (neither occurs in the 2026 report):
1. **Scientific notation.**
   - Excel writes 12-digit and very small numbers in scientific notation with 6 significant digits, and the CSV import reads that text back as a different number (`1.23457E+11` becomes 123,457,000,000).
   - The native importer refuses such a report.
2. **Near-zero FX rows.**
   - A day whose Forex P/L rows cancel except for a floating-point remainder (for example 0.1 + 0.2 − 0.3) is kept by the workbook as a near-zero FXM row (`5.55112E-17`). The CSV import would accept it.
   - The native importer refuses such a report, and never drops the row silently.
3. **If either occurs:**
   - import that report through the Excel workbook and CSV fallback
   - keep the refusal message and the report's SHA-256 in the evidence store
   - raise it for review

   No change to the workbook or the CSV import is proposed.

**Batch 2a acceptance record (2026-12-16).** Batch 2a was accepted with these items recorded explicitly:
1. **Historical transfer discrepancies (pre-C15).**
   - Three IBKR ISA incoming transfers (ISA_UK, 2025-06-02: POLB stored as asset POLB.L, PLTR, PYPL) are stored on DEV with `cash_value` 0. This is the import behaviour from before C15 (2026-09-24). Today's import, and therefore the native path, stores the blank cash value as blank.
   - Exact matching is **not** weakened for them.
   - The historical transactions are **not** altered.
   - They are **never** re-imported automatically.
   - In batch 2c they must appear as review items. Their handling needs a separately approved decision. The same applies to any other historical row stored under earlier import rules that the adoption dry run finds.
2. **FX reconciliation: decision outstanding for batch 2c.**
   - The design's control "total of daily FXM = Forex P/L total" (§8) is not exactly equal in floating point for IBKR ISA:
     - 2026: FXM total −10.977466999999999 against Forex P/L total −10.977466999999995
     - 2025: −276.28389700000025 against −276.28389699999985
   - IBKR TRD is identical in both years.
   - The difference comes only from adding in a different order. Batch 2c must decide, for approval, how this control is evaluated. No tolerance may be introduced without that approval.
3. **Historical order is preserved during adoption.**
   - Adoption writes only `source_key`. Every other column, including `date` and `created_at`, is unchanged, so the replay order of historical transactions is unchanged.
   - The adapter's source-report order for tied rows applies only to new rows.
   - Batch 2b's database before-and-after check enforces that nothing else changes.
4. **Unsupported numerical cases and the Excel fallback.**
   - Any value outside the approved number rule stops the whole report with `IBKR.UnsupportedValue`, which names the field, the value, the reason and the fallback. That covers anything Excel writes in scientific notation (12 or more integer digits, very small numbers), unproven shortening, near-zero FX days and unproven Text.From forms.
   - Nothing from such a report is imported.
   - The Excel workbook and the HoldingsHub CSV import remain the fallback. The case is recorded for review, as described under "Known limitations" above.

**Batch 2b: adoption safeguards (approved 2026-12-16; ACCEPTED AND COMPLETE 2026-12-16, on DEV only).**

*Database check* (migration `20261220090000_ingest_commit_adoption_full_row_check.sql`, DEV only):
- Under the owner lock and the targets' row locks, `ingest_commit` captures every column of each adoption target except `source_key`, applies the update, then requires:
  - each target to be identical in every other column (so a column added later is covered automatically)
  - `source_key` to be the adopted key
  - every adoption to be applied exactly once
- Otherwise it raises `HH409` ("adoption_changed_row"). The whole call rolls back: no key, no inserted row, no run update. The native path records the run as failed with that code, as for the other stale-plan refusals; `commit.ts` needed no change.
- Signature, other checks, locks, return value and grants are unchanged.

*Planner check* (`src/lib/ingest/plan.ts`):
- `mirrorTriggerWouldChange` mirrors the `mirror_settle_to_cash` trigger: a BUY/SELL with an empty cash value and a settlement value, or an empty cash currency and a settlement currency.
- An exact match on such a row goes to review (`adoption_would_change`): it is neither adopted nor imported as a second copy. The plan is held, and the row is shown once, against the report row.
- Historical rows are never repaired or altered. DEV has no such row today; the check is for PROD and future data.

*Historical order:* adoption still writes only `source_key`. The database check now proves that `date`, `created_at` and every other column are unchanged, so replay order cannot change.

*Safeguards followed:*
- verified DEV backup (restored into a scratch database: all tables and the function identical)
- the new checks run first against the old function: they failed, proving the gap
- rolled-back trial: applied, checks passed, rolled back; function, grants, data and accounting identical to before
- applied; data and accounting identical to before after every check
- evidence, the rollback script and the previous function are in the evidence store (`migrations/batch2b/`). Not on PROD.

*Checks:*
- `tests/db/broker-ingestion-adoption.check.sql`, 17 checks, rolled back:
  - trigger-affected BUY/SELL adoptions refused, all or nothing
  - changes to other columns (notes, `created_at`) by any update trigger refused
  - duplicate adoptions refused
  - normal adoption still changes `source_key` only
  - no DEV row in the trigger-affected state
- All earlier ingestion database checks pass: foundation, import-name, concurrency, runs and CSV.
- Standard tests: 1,168 passed: the 1,158 from batch 2a, every one still present with the same name and result, plus 10 new planner tests.

**Production prerequisite added:** the migration `20261220090000`, fourth in the production prerequisites list, applied after the three earlier ones and verified, needs its own approval like them.

**Next step after acceptance: batch 2c** (server preview and confirm for the native IBKR import). Approved 2026-12-16 and implemented 2026-12-17; see the batch 2c record below. Both open decisions are resolved there: the FX reconciliation control, and the pre-C15 transfers, which were resolved by the correction recorded after it.

**Batch 2c: server preview and confirm (accepted 2026-12-17, subject to and including the report-coverage amendment below; DEV only).**

*What it does.* One original IBKR Flex report containing both linked accounts is previewed, then confirmed, on the server. The steps are the existing ones; no shared rule was changed:
1. The report is stored in the protected report store.
2. The accepted adapter reads it.
3. The report controls run.
4. The CSV import's own validation, asset resolution and cash-leg rules apply.
5. The shared planner decides each row.
6. The shared commit engine writes.

*Code:*
- `src/lib/ingest/ibkrImport.ts`: preview, confirm, asset creation, acknowledgement, and the read-only dry run.
- `src/lib/ingest/adapters/ibkrControls.ts`: IBKR-only report controls.
- `src/lib/ingest/ackBinding.ts` and `src/lib/ingest/acknowledge.ts`: bound acknowledgements.
- `src/app/api/import-broker/route.ts`: a thin, authenticated route (`?broker=IBKR&stage=preview|create_assets|acknowledge|confirm`). The browser sends only the stored report's SHA-256 and the stated period, never rows.
- `src/lib/importTransactions.ts`: the CSV route's validation, ticker lookup, asset creation and CSV parsing moved, unchanged, into exported functions that both paths call. Behaviour is unchanged: the 249 CSV import tests and their snapshots are unchanged, and the live CSV database check passes.
- `src/lib/ingest/commit.ts`: bound acknowledgements and the read-back check.
- `tools/ibkr-dryrun/run.ts`: the read-only dry-run tool (DEV only).
- No migration.

*Decisions implemented (approved 2026-12-16):*
- **Every line accounted for.** Each Trades, Cash Transactions and Transfers line must produce exactly one row of its own section, account and line, or be an excluded GBP.USD line. Each Corporate Action pair must produce one SPL, and no output row may be unexplained. Any other Forex P/L level of detail than TRANSACTION stops the report.
- **FX control, exact decimal.** Every Forex P/L event belongs to exactly one account and day. Each day's FXM value must equal the workbook's own sum for that day, so imported values are unchanged. Exact decimal totals and event counts must agree. No tolerance is used. A difference caused only by floating-point addition order passes, and any real difference stops the report.
- **Both accounts required.** A report missing a linked account stops (`account_missing`), unless the user confirms that account had no activity in the period (amendment below). Accounts come only from `portfolios.broker_account_ref`. The matched portfolio must be the account's own.
- **Strict validation.** Any row the CSV rules would reject or ignore stops the whole report (`rows_not_valid`), as does any row that row-building skips (`rows_not_built`). New tickers stop the plan until the confirmed assets exist (`needs_assets`); only the report's own tickers can be created.
- **Stated period and completeness kept separate.** The user's stated period is recorded as stated (`coverage_source = 'user_stated'`, `reconciliation.report.statedPeriod`). It is accepted, never verified, as complete through its end date only if all of the following hold (`reconciliation.report.coverage`, amended below):
  - the end is before the upload day
  - both accounts are present
  - every control passes
  - no row falls outside the period (otherwise the plan is blocked)

  The controls are recorded with the run. See consideration 2 below for what this does not prove.
- **Bound acknowledgements.** An acknowledgement is stored as `ack1:` followed by the item's key, the reviewed rows and a SHA-256 of their 13 financial fields. It applies only while those values are unchanged. If the stored transaction or the broker's figures change, the item returns to review. Plain stored keys are ignored. A note is required. Recording requires the exact preview fingerprint the user reviewed. Pairing a report row with its existing transaction is allowed only for a near match.
- **Read-back after commit.** The expected rows are recorded on the run before the commit. After it, each stored row is checked against them: one row per key, its values, and its notes.
  - A mismatch holds the run (`readback_mismatch`). A held run does not advance the import position, is never committed again, and blocks new confirms for its portfolios.
  - If the rows cannot be read, the run stays committed and the position is not advanced (`readback_failed`). Retrying the same run id finishes it.
- **Dry run.** The dry run uses a read-only client: every write and function call throws. It writes nothing to the report store or the database and creates no run. Where a portfolio has no baseline, it uses an in-memory stand-in baseline equal to the stated end, so nothing counts as new. The result has no run id and no fingerprint, and cannot be confirmed: a real confirm recalculates from stored data. The tool's labelled, analysis-only options are `--stand-in-asset` and `--only-report-accounts`.

*DEV configuration (each approved separately):*
- (a) `broker_account_ref` was set on the two DEV IBKR portfolios from the protected account map (2026-12-17, after a verified backup).
- (b) The report store is `~/holdingshub-report-store` (owner-only), with `HOLDINGSHUB_REPORT_STORE` in `.env.local` (2026-12-17).
- (c) Transfer acknowledgements: not needed after the correction below.
- (d) Baselines: **not assigned** to any real portfolio. No key has been adopted on real data, and the 59 newer 2026 rows have not been imported.

*Verification (2026-12-17):*
- Standard tests: 1,235 passed, 0 failed. All 1,168 earlier tests are still present with the same result, plus 67 new ones (14 of them from the coverage amendment).
- 23 safeguards were broken deliberately, one at a time; the tests caught each one.
- Type check is clean, and the scratch build succeeds (existing Edge Runtime warnings only).
- Adapter parity is unchanged (2025 and 2026). The rows passed to the CSV validation code are identical to those from Excel's saved CSV: 163/163 and 180/180.
- Database checks on DEV, all passing:
  - the new `tests/db/broker-ingestion-ibkr.check.ts` (36 checks after the amendment)
  - foundation (56), adoption (17), import name (C18) and concurrency
  - runs (27) and CSV (35, including the live HTTP section)
- An unauthenticated request to the new route is refused (401).
- The new database check fails when the read-back is skipped and when the acknowledgement binding is disabled.
- After all database tests, every public table was byte-identical to before, the accounting snapshot was identical, and no synthetic user, portfolio, asset, run, acknowledgement or stored report remained.
- Real reports, read-only: the controls pass on every IBKR report for 2021–2026. Dry-run results are in the correction record below.

The new database check covers:
- preview, confirm, both accounts, the protected store, transfers and the read-back
- duplicate prevention and overlapping reports
- adoption of exact historical matches (source key only)
- the near-match review and the acknowledgement concurrency gap
- a lost reply after the commit, a commit that never landed, a stale plan, and refused reports (C3, single account, unfinished period)
- a read-back that cannot be done, and a read-back mismatch: held, no position, no re-commit, `portfolio_held`

*Acceptance considerations:*
1. **Acknowledgement concurrency gap.** Recording re-checks the preview fingerprint, then writes with a single all-or-nothing insert that ignores duplicates. It is not one database transaction under the owner lock, because that would need a migration. The gap is harmless:
   - An acknowledgement applies only to the exact values reviewed. A change landing between the re-check and the write leaves the acknowledgement stored but not applied, and the item returns to review. The database check demonstrates this.
   - Identical concurrent requests store one record, because of the unique index on `(portfolio_id, source_key)`.
   - A held plan can never be confirmed, so an acknowledgement cannot race a commit of the item it covers.
   - Acknowledgements are never deleted by the application.

   No amendment is needed. A database function under the owner lock remains possible later (Desirable; it needs a migration).
2. **User-stated coverage and verified completeness: amended (approved and implemented 2026-12-17, code only, no migration).** For a manual IBKR report, the end date is the user's statement (the plain Flex CSV has no period metadata). The system verifies independently:
   - the end is before the upload day
   - every linked account has rows or is confirmed by the user as without activity
   - every line is accounted for and the FX control passes
   - no row is outside the stated period

   It cannot verify that the report actually runs to the stated end. Before the amendment, an overstated period (for example states December, but the report was run to June) would have advanced the import position past the missing months. A later report starting after it would then not have shown them as a gap.

   *The amendment* keeps requested coverage, observed activity and verified completeness apart, using existing run metadata (no schema change):
   - **Requested coverage:** `reconciliation.report.coverage.requested`, with `source: 'user_stated'`.
   - **Accepted, not verified:** `acceptedThrough` is the run's `complete_through`; `verified: false`.
   - **Verified position:** counts broker-evidenced runs only (`importPositions(…, { verifiedOnly: true })`), so a stated end never advances it. The planner measures gaps from it. Where only earlier stated periods reach a report's start, the plan is held (`coverage_unverified`) until the user explicitly confirms relying on them (`acceptStatedCoverage`). The confirmation is part of the plan fingerprint and is recorded as `reliesOnStatedCoverage`. Beyond even the stated coverage, the hold is `coverage_gap`, and no confirmation bridges it.
   - **Observed activity (information only):** `observedActivity` per account, giving row count and first and last activity date, shown in the preview and recorded on the run. Never used as evidence: no warning or hold comes from the age of the last activity or from an empty account.
   - **Dormant accounts:** an account without rows needs the user's explicit "no activity" confirmation (`noActivity`, recorded as `user_confirmed`); otherwise the report is refused as missing that account's data. A confirmation is refused if it names an account that has rows (`no_activity_contradicted`) or a portfolio not linked to IBKR. It is bound to the approved preview: a confirm without it is refused. The real IBKR reports so far do not show how IBKR writes a combined report with a dormant account (2021–2023 hold one account each; 2024–2025 have activity in both), so the manual rule does not depend on an empty section set.
   - **Unattended imports:** `confirmIngest` refuses an automated run whose coverage source is not broker evidence (`coverage_not_verified`). The automated IBKR design must take each account's presence and period from the broker (control query, §5), so dormant accounts pass without warnings.

   Consequence for manual use: each manual report that starts after the verified position needs the user's explicit reliance on earlier stated periods, or a report reaching back to the verified position (for now, the baseline). This is intended: manual imports can proceed, but never create a false verified position.

   An overstated FX day treated as final early cannot be counted twice: a later, different total for an imported day goes to review (`fxm_total_changed`).

   *Tests:*
   - `tests/ingest/ibkr-import.spec.ts`: 12 new tests, covering an overstated period, a gap held and not concealed, the missed rows found by a covering report, explicit reliance, a real gap beyond stated coverage, broker evidence, an automated refusal, and dormant accounts.
   - `plan.spec.ts`: 1 new test (the gap codes).
   - `import-broker-route.spec.ts`: 1 new test (confirmations passed through).
   - DB check `broker-ingestion-ibkr.check.ts` on DEV: 36/36. New are check 3 (held without the confirmation) and check 9 (overstated period with a dormant account on real Postgres).
   - Disabling the verified-only filter makes 5 tests fail.
3. **Report completeness risk:** a report cut cleanly inside its last section cannot be detected (recorded below; Essential before unattended ingestion).

*Known limits:*
- Corporate Action type FS (forward split) is refused, as in the workbook.
- One account alias appearing in two section sets is refused.
- Lint: the new files use `any` in the existing style (no new rule categories).

*Before PROD (each needs its own approval):*
- the migrations already listed
- the PROD report-store folder and its backup
- `broker_account_ref` on the PROD IBKR portfolios
- the same pre-C15 correction on PROD
- held-run resolution before unattended operation

*Not in 2c:* the import page (2d), baselines, real-data adoption and imports (2e).

**Batch 2d: the import page (approved 2026-12-17; ACCEPTED AND COMPLETE 2026-12-17, including both amendments; DEV only).**

*What it does.* The existing import page offers a **Report type**: "HoldingsHub CSV" (the default, which includes the Excel workbooks' output and works exactly as before) or "IBKR Flex report (original)". The IBKR type shows a small panel on the same page, in the same style. It calls the batch 2c route; every check stays on the server, and the page only presents the answer. No migration, no new dependency, no change to accounting, planning or commit rules.

*Code:*
- `src/app/import/page.tsx`: the report type choice, a first-line check of the chosen file, and the broker panel. The CSV flow's own code is unchanged.
- `src/app/import/NewTickersPanel.tsx`: the existing New Tickers block, moved unchanged (verified text-identical) and used by both flows.
- `src/app/import/BrokerReportImport.tsx`: the IBKR panel.
- `src/lib/ingest/brokerImportView.ts`: plain helpers (report types, recognition, Confirm rule, plan presentation, outcome wording, the unresolved-confirm record).
- `src/lib/ingest/adapters/ibkr.ts`: one added read-only export, `isIbkrSectionHeaderLine`, reusing the adapter's own section signatures. The adapter's behaviour is unchanged.
- `src/lib/ingest/ibkrImport.ts`: an `account_missing` refusal now also lists the accounts without rows (portfolio id and import name), so the page can offer the "no activity" confirmation. Additive only.

*Behaviour:*
- **Report types** are one list. Trading 212 is added later as one more entry with its broker code; the route already takes `?broker=`. Not implemented.
- **File recognition.** For the IBKR type, a file whose first line is not an IBKR section header cannot be previewed (the adapter would refuse it anyway). For the HoldingsHub CSV type nothing is restricted: a positively recognised IBKR report only gets an advisory note, and Preview stays available.
- **Coverage** is shown as three separate things: the requested period, labelled "stated by you, unverified"; "Verification: not verified", stating that an import records the period as stated and does not establish verified coverage; and the observed activity per account, labelled information only.
- **Dormant accounts.** After an `account_missing` refusal, a tick box per missing account records the user's "no activity" confirmation and previews again. **Stated coverage:** a tick box appears only for a `coverage_unverified` hold, never for `coverage_gap`.
- **Shown:** report checks, counts by outcome, rows grouped by outcome (review and rejected open), near-match differing fields, holds and hard stops, and existing-side review items. Portfolio import names are shown, never full account numbers; anything that looks like one in a server message is shortened (`U…123`).
- **New assets** use the existing New Tickers block and the 2c `create_assets` step, then preview again.
- **Confirm** is enabled only for a plan the server marked ready, with its run id and fingerprint, while nothing is in flight and no earlier confirm is unresolved. Any change of file, period or confirmation discards the preview.
- **Outcomes and safe retry.** Before a confirm is sent, its run id, report, period, fingerprint and confirmations are stored in the browser (`localStorage`). Complete, nothing new, held, failed, and a refusal on the first attempt are final. Committed, transfers pending, in progress, unknown, a lost reply, a reply without a result, and a refusal after an earlier attempt are not final. Until the outcome is final, the page shows the unresolved import (also after a reload), allows only "Check result" or "Finish import", which repeat the same confirm with the same run id, and keeps every new confirm disabled. A deliberate "Stop tracking" (with a warning) is the only other way out. Held runs are not resolved here (held-run resolution remains separate).

*Amendments after the DEV browser check (requested 2026-12-17):*
1. **No baseline = not assessed.** Without a baseline the planner rejects each row before matching, so the preview showed 180 rejected rows and 180 existing transactions "missing from the report", although the dry runs show all 180 match. The page now shows those rows as "Not assessed (no baseline)" and those transactions as "not compared", with a note that matching has not been assessed. Neither appears as a rejection or a discrepancy. Only portfolios with a `missing_baseline` hard stop are affected; genuine findings elsewhere are shown as before. The plan, its fingerprint and its blocked status are unchanged (presentation only, `planView`).
2. **Stale status messages.** Choosing another file or changing the period now clears the preview and its status message through one helper (`invalidatePreview`). A completed import's result stays shown when the page clears the file afterwards. The unresolved-confirm record is never touched by this.

*Verification (2026-12-17):*
- Standard tests: 1,278 passed, 0 failed (5 skipped or todo, as before). All 1,235 earlier passing tests are present by name with the same result, plus 43 new ones: `tests/ingest/broker-import-view.spec.ts` (30), `tests/components/brokerImportPage.spec.ts` (12), `tests/ingest/ibkr-import.spec.ts` (1).
- 18 safeguards were broken deliberately, one at a time; the tests caught each one (12 for the batch, 6 for the amendments).
- Type check clean. Lint counts in changed existing files equal HEAD; new files clean. The scratch build succeeds (existing Edge Runtime warnings only).
- DEV browser check by the user (preview only; nothing confirmed or created):
  - CSV: an Excel-generated HoldingsHub CSV previewed as before (163 valid, 0 invalid, 2 new tickers, 124 duplicate warnings).
  - IBKR 2026 report: 130 ISA and 33 TRD rows, all 596 data lines accounted for, FX control passed, EL and SNDK identified as new tickers.
  - IBKR 2025 report: 180 rows, every check passed, confirmation blocked because both baselines are missing.
  - Wrong-type recognition worked in both directions. Layout and styling accepted.
  - Final re-check after the amendments: both confirmed working; the revised 2025 preview accepted.
- DEV database: every public table byte-identical before and after, apart from one `fx_rates` row for 2026-12-17 written by the dashboard's existing daily FX cache (`src/lib/fx.ts`) when the home page loaded at sign-in. Not from the import page. The protected report store holds the two previewed reports (`3fbff4c1ae8f`, `b263e0aaa311`), as approved.

*Recorded for later (not in 2d):*
- **Acknowledgement recording on the page** (Desirable; deferred by decision 2026-12-17). The server step (`stage=acknowledge`) is retained unchanged. Required UI: select open review items (with "also record the existing transaction" for a near match), enter the required note, record against the reviewed fingerprint, then preview again.
- **CSV duplicate-warning list** (Desirable, future UI improvement only). A long list (124 rows in the check above) is hard to review. Not changed in this batch.
- The unresolved-confirm record is kept per browser. Another browser does not see it; the server-side run record is unaffected.
- Previewing the 2026 report beyond the new-asset step needs EL and SNDK as assets (a DEV write), left to 2e.

*Not in 2d:* real imports, asset creation, baselines, adoption, Trading 212, automation, PROD (all 2e or later, each needing approval).

**Pre-C15 zero-versus-blank correction (approved 2026-12-17; applied on DEV only).** This resolves batch 2a acceptance item 1 by a specific, approved, one-off data correction. Exact matching was not weakened, and transaction immutability is unchanged apart from this recorded exception (ACCOUNTING.md §15 item 3).
- **Found by the batch 2c dry runs:** beyond the 3 transfers, IBKR rows stored before C15 also hold `cash_fx_to_portfolio` 0 where the report's FX rate is blank. In total:
  - 133 FXM and 1 SPL with that field at 0
  - 8 ISA security TINs with `cash_value` 0: the 3 from 2025 and 5 dated 2024-03-18
- **Evidence:** all 142 rows were verified against the original IBKR reports for 2021–2026 (archived originals, SHA-256 recorded).
  - 140 were dry-run near matches whose only differing field is the corrected one.
  - The 2 FXM rows of 2024-12-31 were compared field by field. The planner defers the final day's FXM of a stated period.
  - Single-account archive years were analysed with the dry-run tool's analysis-only `--only-report-accounts`. The import's refusal of single-account reports is unchanged.
- **Applied:** in one transaction with full-row hash checks, after a verified backup. A trial apply, rollback and reapply was run. The app's accounting snapshot was byte-identical throughout, and only `transactions` changed.
- **Dry runs afterwards:** no near matches remain.
  - 2021, 2022, 2023 and 2025: every row matches exactly.
  - 2024: 142 exact, plus the 2 deferred year-end FXM rows, now equal in every field.
  - 2026 (provisional): 104 exact, plus 59 rows newer than DEV.
- Consequence: the planned transfer acknowledgements (step (c)) are no longer needed for these rows. PROD needs the same correction, separately approved, before its first native import.

**Report completeness risk (Essential before unattended ingestion). CLOSED for v2 (2026-12-17):** the HoldingsHub Export v2 report ends with an EOF record and every section with an EOS row count, so every cut is refused (all 286 line-boundary and 16,707 byte-level truncations of the real sample S3). The text below records the original-format risk, which remains for the original format (no longer accepted natively). A Flex CSV has no end marker. A report cut cleanly at a line break inside the last section of the last account is indistinguishable from a complete report. Every other truncation tested is refused:
- mid-line: `IBKR.TruncatedReport`
- missing sections: `IBKR.IncompleteSectionSet`

This must be resolved before any unattended (scheduled) ingestion. A manually uploaded report is checked by the user's preview review in the meantime.

**Observation, not investigated (recorded 2026-12-17).** The migrated ISA exports for 2022–2024 cover the ISA account before the March 2024 migration. That history is not in HoldingsHub's `IBKR ISA STK` portfolio, which starts on 2024-03-18. This is recorded only: there is no investigation, import or change. The 2022 export also contains a forward split (Corporate Action type FS), which the adapter does not support. The 2024 export has the old and new accounts under one alias, which the adapter refuses.


**Batch 2e: DEV verification (plan approved in principle 2026-12-17; each checkpoint approved separately).**

*Step 1: baseline reconciliation at 25 September 2026 (read-only; accepted 2026-12-17).* The user supplied the IBKR Activity Statements for both accounts dated 25 September 2026. Account identities and dates were verified against the linked portfolios. Evidence is in the protected store (`reconciliation/baseline-2026-09-25/`), never committed.
- **IBKR ISA STK:** exact. Ending cash £16,496.71 equals HoldingsHub; there is no foreign-currency cash; all 13 holding quantities are equal. Accrued interest and dividends are not cash and are not compared.
- **IBKR TRD STK:** all 3 holding quantities are equal. Cash was reconciled under the mixed-currency rule (§8):
  1. USD rebuilt from the archived 2021–2026 reports is $1,830.990068, equal to the statement. The GBP cost basis of that USD, rebuilt from IBKR's Forex P/L ledger, is £1,361.078314, exactly equal to the statement.
  2. Statement GBP cash plus the USD cost basis is £1,366.91. HoldingsHub shows £1,366.63.
  3. The statement's ending cash (£1,388.19) exceeds £1,366.91 by £21.282568. This equals the USD revalued at the statement rate (0.75498) less its cost basis, and IBKR's reported unrealised currency gain (£21.282571, the USD shown to 6 decimals). It is entirely unrealised revaluation.
  4. The remaining −£0.277262 is fully itemised below. On every other day since 2021, HoldingsHub's cash equals IBKR's GBP cash plus the GBP cost of its USD, to IBKR's 6-decimal rounding (−£0.0000007 in total).

*Approved TRD reconciling items (2026-12-17).* These are six specific, evidenced exceptions. They do not permit unexplained differences of a similar size. Each is an OTLY ADR fee, a USD "Other Fees" cash transaction:
- **Cause.** IBKR values the fee at the fee-date rate in Cash Transactions (`FXRateToBase`), but in its Forex P/L ledger at a later posting-date rate, implied as `Proceeds ÷ |Quantity|`. HoldingsHub stores the fee as an OTR at the first rate, plus the realised P/L that IBKR calculated on the second rate. This follows the accepted importer and Excel behaviour.
- **Calculation.** HoldingsHub's GBP effect minus IBKR's cost-basis effect = |USD fee| × (Forex P/L ledger rate − Cash Transactions rate).
- **References.** Account `IBKR TRD STK`. The sections are Cash Transactions (type Other Fees, symbol OTLY or OTLY.OLD) and Forex P/L (TRANSACTION level, description "OTLY… ADR Fee…"). The sources are the archived Flex reports for the year shown (SHA-256 prefixes: 2022 `2a61c1f3ab4f`, 2023 `3aae8cf99da1`, 2024 `36173d61f3bf`, 2025 `b263e0aaa311`, 2026 `3fbff4c1ae8f`). These sections carry no transaction ID, so each item is identified by date, description and amounts.

  | Fee date | USD fee | Cash Txn rate | Forex P/L posting date, rate | HoldingsHub OTR + FXM | IBKR cost removed | Difference |
  |---|---|---|---|---|---|---|
  | 2022-06-09 | −11.00 | 0.83354 | 2022-06-14, 0.800350 | −9.168940 − 0.115668 | −8.919518 | **−0.365090** |
  | 2023-06-09 | −5.00 | 0.78218 | 2023-06-15, 0.795070 | −3.910900 − 0.078976 | −4.054326 | **+0.064450** |
  | 2024-06-11 | −2.50 | 0.78353 | 2024-06-13, 0.784930 | −1.958825 + 0.027035 | −1.935290 | **+0.003500** |
  | 2025-02-19 | −1.58 (net of −1.58, +1.58, −1.58) | 0.78928 | 2025-02-20, 0.794520 | −1.2470624 + 0 | −1.255342 | **+0.0082796** |
  | 2025-06-10 | −1.25 | 0.73680 | 2025-06-13, 0.740790 | −0.921000 − 0.003050 | −0.929037 | **+0.004987** |
  | 2026-06-09 | −1.25 | 0.74535 | 2026-06-11, 0.747440 | −0.9316875 − 0.000337 | −0.934637 | **+0.0026125** |
  | **Total** | | | | | | **−0.2812609** |

  *Exact values (approved 2026-12-18).* The table first showed the 2025-02-19 and 2026-06-09 items rounded to 6 decimals (+0.008280, +0.002613), because the HoldingsHub OTR column was rounded (−1.247062, −0.931688). The exact values (−1.58 × 0.78928 = −1.2470624; −1.25 × 0.74535 = −0.9316875) are approved and are the ones the automated reconciliation uses. Reconciliation of the totals: the six exact items total −0.2812609, which is the total approved on 2026-12-17 (−0.281261) to 6 decimals; the 6-decimal row values add up to −0.281260 only because two rows were rounded separately. The four other items are exact as shown.

  - **IBKR-side GBP difference.** The statement's GBP cash (£5.827465) is £0.004000 lower than the GBP movements in the archived reports (£5.831465). This is sub-penny, on IBKR's side, and not located; additional annual statements were declined.
  - **Total.** −0.281261 + 0.004000 − 0.0000007 = −0.277262. At full precision (2026-12-18): −0.2812609 + 0.004000 = −0.2772609 itemised, plus an unrounded residual of −0.000000693 (the "−0.0000007"), = −0.277261593, which is −0.277262 to 6 decimals. With the items above recorded, HoldingsHub equals the statement's GBP cash plus USD cost basis to the penny (£1,366.91).
  - **Not caused by the parked OTR sign issue.** No day shows a sign inversion. The 2025-02-19 rows mirror IBKR's own −1.58, +1.58, −1.58.
- **No change.** No accounting rule, historical row, balancing entry or tolerance was introduced (decision 2026-12-17, option A).

*Requirement for automated reconciliation (Essential, recorded 2026-12-17).* Future ADR-fee valuation differences, and any other difference between HoldingsHub's GBP cash and the broker's GBP cash plus foreign-currency cost basis, must be independently identified and explained, item by item, from the broker's records: the Cash Transactions rate against the Forex P/L posting rate for the same fee. They must never be silently ignored or absorbed by a tolerance. An unexplained difference is a reconciliation mismatch (§8). Changing how the importer values fees posted on a later date was recorded as option B (Desirable, not approved); it would need its own approval and a separately approved historical correction.

*Step 2: baselines (approved and applied on DEV, 2026-12-17).*
- **Backup first.** A full DEV dump was taken (SHA-256 `356c09c9…`, recorded in the protected store). It was restore-verified into a scratch database, since dropped: all 12 public tables were identical to live DEV (row counts and full-content digests). The pg_restore errors concern Supabase platform objects only, as in earlier batches.
- **Applied.** `portfolios.ingest_baseline = 2026-09-25` for `IBKR ISA STK` and `IBKR TRD STK` only. The update ran in one guarded transaction, with checks before and after: exactly the two IBKR portfolios, none already baselined, and no other column or portfolio changed. A rollback script is kept in the protected store. It is valid only while no import run exists; after any adoption or import, the backup is the rollback.
- **Verified.** Of the 12 public tables, only `portfolios` changed: the two baseline dates, with every other column of those rows unchanged. The other 5 portfolios are byte-identical. `transactions` (1,792 rows), `transfers`, `assets`, `import_runs` (0) and `import_acknowledgements` (0) are byte-identical. The application's accounting snapshot (all 7 portfolios and the global totals: holdings, cost and cash) is byte-identical to before.

*Not yet done (each needs approval):* historical adoption, new assets (EL, SNDK), transaction imports, duplicate and overlap tests, and PROD.

*Step 3: historical adoption (accepted and complete on DEV 2026-12-17).* The scope was decided as follows:
- 2021–2023 adoption is deferred (30 TRD rows; no ISA no-activity declaration is made).
- The Migrated ISA reports are excluded from import: they are the pre-migration account, under the same alias.
- The target is 428 rows: 2025 (180), R1 (26), 2024 (118) and R2 (104).
- Every report period is recorded as user-stated (unverified), not broker-verified. R1 covers 2024-12-02 to 2025-01-31, because IBKR would not allow 1 December to be selected.
- Before the runs, a DEV backup was taken and its restore was tested.

| Run | Report (sha256 prefix) | Stated period | Adopted (ISA / TRD) | Already imported | Result |
|---|---|---|---|---|---|
| 4 | 2025 archive `b263e0aaa311` | 2025-01-01 to 2025-12-31 | 180 (135 / 45) | 0 | complete after the fix below, using Finish import with the same run id; read-back 180 |
| 5 | R1 `94a0a14e351e` | 2024-12-02 to 2025-01-31 | 26 (15 / 11) | 8 | complete on the first attempt; read-back 26 |
| 6 | 2024 archive `36173d61f3bf` | 2024-01-01 to 2024-12-31 | 118 (76 / 42) | 26 | complete on the first attempt; read-back 118 |
| 7 | R2 `e7a4b3905ecc` | 2026-01-01 to 2026-09-25 | 104 (79 / 25) | 0 | complete on the first attempt; read-back 104 |

Every run had 0 new, deferred, review or rejected rows and no holds, and its report checks and FX control passed. Each browser preview was checked independently before it was confirmed: a fresh dry run gave an identical plan, the stored report was byte-identical to the archived original, and the database was unchanged since the previous run.

**Final verification (2026-12-17).**
- Exactly 428 source keys were assigned (ISA 305, TRD 123). No keys existed before. They equal the union of the four confirmed plans, with no overlap, and each key is unique within its portfolio. No portfolio outside IBKR has a key.
- All 1,792 transactions are present. Compared with the state before adoption, no field other than `source_key` changed on any row.
- The 30 deferred TRD rows (2021: 2, 2022: 17, 2023: 11) are untouched and unkeyed. They are the only IBKR rows (458 in total) without a key.
- Only `import_runs` (4 runs, all complete, coverage user-stated and unverified) and the transaction keys changed. No assets, acknowledgements or other tables changed. The baselines are unchanged at 2026-09-25.
- The application's accounting snapshot (all 7 portfolios and the global totals) is byte-identical to before adoption.

*Still required before genuine new transaction imports (Essential):* a positive account-identity check. The old and current ISA accounts share the alias `2022_ISA`, and Flex reports carry only the alias. The header/trailer sample investigation is approved and awaiting samples. *(Addressed in code 2026-12-17 by HoldingsHub Export v2, below; Step D pending.)* Not done: new assets (EL, SNDK), genuine imports, overlap and duplicate tests, and PROD.

**Run 4 read-back failure and fix (URL length).**
- Run 4 (the 2025 archive) committed correctly: 180 keys, nothing else changed, accounting identical. Its read-back then failed with "URI too long".
- Cause: the read-back sent up to 200 source keys in one PostgREST `in()` filter in the request URL. For this run that was 10,068 characters, and the API refuses about 8,192.
- The run stayed committed and unverified, and did not advance the import position, as designed.
- Fix: every `in()` lookup in `commit.ts` (seven lookups) is batched by its encoded URL length, at most 3,000 characters and 200 values per batch, instead of by a count of 200. Each distinct value is in exactly one batch, and a value too long to send is refused.
- Regression tests: `tests/ingest/commit-in-chunks.spec.ts` and `commit-url-length.spec.ts`. The fake database refuses URLs over 8,192 characters, measured on real postgrest-js builders. 11 of the 12 new tests fail against the original code, and 8 deliberate breaks were all caught.

*Recorded for later (Desirable, separate improvement; not part of this fix):* the legacy CSV import's duplicate check (`src/lib/importTransactions.ts`) sends all distinct dates of a file in one `in('date', …)` filter. A very large CSV could exceed the same URL limit. It is unchanged.

*Recorded for later (Desirable, minor UI improvement; observed during run 6, 2026-12-17; not changed):* when Confirm & Import is clicked, the yellow "An earlier IBKR import has not finished … no reply received" box appears briefly until the reply arrives. This is expected: the page records the run id before sending the confirmation (`BrokerReportImport.tsx`, `sendConfirm`), so it can be checked again if the page is closed or the reply is lost. The wording is misleading for a confirmation that is still in progress. A possible improvement is to hide or reword the box while that confirmation is being sent, without changing when the run id is recorded.

*Recorded for later (Desirable, minor UI improvement; requested 2026-12-17; not changed):* the green "Import complete" message should show the numbers adopted, newly imported and skipped (already imported). It should also say more clearly whether the report's dates are broker-verified or only stated by the user.

**HoldingsHub Export v2: positive account identity and report-stated coverage (2026-12-17; ACCEPTED AND COMPLETE 2026-12-17 on DEV, including Step D and the browser acceptance).**

*Investigation (read-only).* Samples from a new Flex query "HoldingsHub Export v2" (the five sections of query 1269596, plus header and trailer records; the original query is unchanged). Archived in the protected store: S1 `329d1bbd5cd5` and S2 `5cec8aa6dcfe` (alias display on), S3 `e30c8522c334` (alias display off).
- Layout: `BOF` (login account, query name, period from/to, generation time `YYYY-MM-DD;HH:MM:SS`), then per account `BOA` / five × (`BOS` code name, header row, rows, `EOS` code count total) / `EOA`, then `EOF`, with no final line break. The first column is `ClientAccountID`.
- With alias display on, the accounts are aliases, so identity is not positive. With alias display **off** (S3), both account numbers appear in BOA and in all 108 rows, matching the 25 Sep statements. The old ISA account is absent.
- The BOF period equals the requested period. Every EOS count matched its section. A dormant account is listed as BOA plus five empty sections (count 0).
- S1 equals R1 (165 of 165 lines; 34 identical records). S2 and S3 equal the December report's October window (20 identical records, keys and order). Source keys carry no account label, so the 428 existing keys are unaffected.

*Decision (user, 2026-12-17).* The native importer requires the positively identified v2 format. The original query and the Excel/CSV fallback are retained.

*Implementation: Steps A–C (approved 2026-12-17 with clarifications; ACCEPTED 2026-12-17).*
- **A, adapter** (`adapters/ibkr.ts`): a strict v2 reader.
  - Layout: BOF first; paired BOA/EOA; five sections in fixed order with their codes; the known headers; each EOS count equal to its rows; each row's account equal to its BOA; EOF last, with nothing after it except an optional line break. Anything else is refused whole.
  - The rows then go through the unchanged transformation, so rows, keys, order and controls are identical to the original format (proven on fixtures and on S1/R1 and S3/S2).
  - Every listed account must be mapped, including one with only empty sections.
  - The original-format reader is unchanged.
  - Plus `adapters/ibkrTime.ts`: IBKR's time zone.
- **B, service and route** (`ibkrImport.ts`, `api/import-broker`):
  - The original format is refused (`original_format_not_accepted`, which points to v2 or the Excel/CSV fallback); other files are refused as `not_v2_report`.
  - Every IBKR `broker_account_ref` must be an account number (`account_ref_not_account_number`), and every linked account must be listed (`account_missing`).
  - Coverage comes from BOF as `report_metadata` (verified), with its evidence scope and the report's generation details recorded (account numbers shortened).
  - The end must be before IBKR's today (`period_not_complete`). Generation must be after the last day (`report_generated_too_early`) and not later than now (`report_generated_in_future`).
  - "No activity" confirmations are refused; from/to are no longer taken from the user.
  - The same checks run in preview, confirm, acknowledge, asset creation and dry run, so no stage bypasses identity.
  - Unchanged: the planner, commit, acknowledgements, FX control, FXM finality, the stated-coverage reliance (it still applies to earlier `user_stated` runs) and the accounting engine.
- **C, import page:**
  - The "IBKR Flex report (HoldingsHub Export v2)" type recognises the BOF line; an original-format file gets the v2 or Excel/CSV message.
  - The date inputs and the dormant tick box are removed. The preview shows the report period, the generation time (with time zone), the accounts (shortened numbers) and the evidence scope.
  - The HoldingsHub CSV import is unchanged.
- **Dry-run tool:** the period comes from the report (`--from`/`--to`/`--today` refused; `--now` optional). Stand-in assets remain in memory only.

*Verification (2026-12-17).*
- Standard suite: 1,355 passed, 0 failed (baseline 1,291). 23 existing tests were replaced or renamed for the intended behaviour change: 15 service, 3 page, 4 page helpers, 1 route. 87 were added: 46 adapter v2, 26 service, 6 time zone, 9 page/route.
- tsc clean. Lint equal to before in all touched files. Scratch build passes (known Supabase/Edge warnings only).
- 17 deliberate safeguard breaks: all caught.
- DEV DB check `tests/db/broker-ingestion-ibkr.check.ts` (v2, synthetic account numbers): 35/35, with DEV byte-identical before and after (verified backup `dev-pre-v2-db-check-20261217T194755Z.dump`).
- Real files (read-only): formats recognised, parity as above, and every truncation of S3 refused.
- An S3 dry run on current DEV is refused at identity (`account_ref_not_account_number`), as intended while DEV still links by alias.

**Step D: DEV account references (approved and applied 2026-12-17, DEV only).**
- Verified backup first: `dev-pre-stepD-account-refs-20261217T195236Z.dump` (62 TABLE DATA, 1,792 transactions).
- One guarded transaction set `IBKR ISA STK` to `IBKR:U…868` and `IBKR TRD STK` to `IBKR:U…190` (from the 25 Sep statements, paired by alias). Each update required exactly one row with the expected old alias.
- After: only `portfolios` changed, and within it only these two `broker_account_ref` values. Unchanged: 1,792 transactions, the 428 source keys (same checksum), the 4 complete import runs, both baselines (2026-09-25), the other portfolios' links, every other table, and the accounting snapshot (byte-identical).
- Undo: the rollback script restores the two aliases (protected store, `migrations/stepD-account-refs/`).

**S3 coverage-gap test (read-only dry run, 2026-12-17): PASSED.**
- Without the EL asset: `needs_assets`, as expected. With an in-memory EL (USD) stand-in: **held**, `coverage_gap` for both portfolios ("complete only through 2026-09-25"). 19 new rows and 1 FXM deferred (`fxm_not_final`); TRD broker-evidenced dormant; controls pass.
- Nothing written (all tables identical before and after); EL not created.

**S4 historical key-compatibility test (read-only, 2026-12-17): PASSED.**
- S4 `b739286d0153` (v2, 2026-01-01 to 2026-09-25, generated 2026-12-17 14:53:19 US Eastern) equals R2: 327 of 327 lines after removing the v2 records, and 104 identical records, keys and order. Controls are identical.
- Dry run on DEV: **ready**. 104 already imported (ISA 79, TRD 25); 0 new, adopted, deferred, review, acknowledged or rejected; no holds. Coverage comes from the report header (`report_metadata`, verified). Identity, completeness and FX controls pass.
- Database and accounting snapshot identical before and after.

**DEV browser acceptance (preview only, 2026-12-17): PASSED.** The DEV app was run with `npm run dev` only (no price streamer); nothing was confirmed or created.
- S4: 104 already imported (duplicates), everything else 0.
- S3: EL offered as a new ticker (not created); TRD shown as dormant, reported by IBKR.
- R2 under the IBKR type: refused in the page with the v2 / Excel-CSV fallback message (no request sent).
- HoldingsHub CSV flow unchanged: the 2026 workbook output gave 163 valid rows, 0 invalid, 2 new tickers (EL, SNDK), and 183 duplicate warnings, recomputed and confirmed on 163 rows:
  - 104 identical to an existing transaction (ISA 79, TRD 25);
  - 20 with an IBKR trade ID already present, on 20 of those same rows (ISA 15, TRD 5), so 20 rows carry two warnings;
  - 59 dated after the portfolio's baseline (ISA 51, TRD 8): the rows newer than DEV.
- The server received only preview requests. Database tables, counts and the accounting snapshot were identical before and after. The report store gained S3 and S4, as preview stores every upload.
- Observed, not changed: the CSV preview labels warnings with the portfolio's display name, which on DEV includes the full IBKR account number. This predates this work (portfolio names were unchanged by Step D) and belongs to the existing privacy-housekeeping item.

*Outstanding (retained):*
- PROD needs the same Step D, separately approved.
- Deferred (Desirable): the CSV advisory wording "original IBKR report" for a v2 file; portfolio display names containing account numbers (privacy housekeeping); the two earlier UI items (pending-confirm box wording, fuller completion message); the EOS second figure as a control; reassessing the automation control query.
- **Operational validation, summer time (Essential before relying on summer reports).** The US Eastern zone is evidenced only by winter samples (EST, UTC−5). The summer offset (EDT, UTC−4, from 14 March 2027 until 7 November 2027) is an assumption taken from the time-zone database. Check it on the first v2 report generated in that period: compare the header's generation time with the actual time the report was run. Expected: the header shows the US Eastern clock time, 4 hours behind UTC (5 hours behind UK summer time, BST, in the weeks when only one country has changed its clocks). If it differs, stop native IBKR imports until `adapters/ibkrTime.ts` is corrected.

*Recorded (Desirable, deferred):* the EOS second figure (equals sum(Proceeds) for FXTR and sum(Amount) for CTRN in every sample; undocumented) as an extra control; reassessing the separate automation "control query" (§5) now that v2 states its period.

**First genuine IBKR import (DEV, 2026-12-17/18; Steps 1–9 ACCEPTED).** The first import of genuinely new transactions through the native v2 importer and the import page. Plan approved 2026-12-17; each write step approved separately. Evidence is in the protected store, never committed: `dryruns/first-genuine-import/` (Steps 1–3) and `migrations/first-genuine-import/` (Steps 4–8, with README, scripts and SHA-256 sums).

*Reports* (protected store, SHA-256 prefixes; reconciliation date agreed as 16 December 2026):
- N1 `8e83b44bb09c`: HoldingsHub Export v2, 2026-01-01 to 2026-12-16, generated 2026-12-17 15:23:26 US Eastern (EST).
- A1 `5eb00347d70b` and A2 `fce7f195d2da`: daily Activity Statements for the ISA and TRD accounts, 16 December 2026 (CSV).

*Steps 1–3 (read-only).*
- v2 structure, account identity (both account numbers equal the DEV links and the statements) and the report-stated period all passed.
- Historical matching: N1 equals S4 for 1 Jan to 25 Sep (104 rows, keys and order) and the earlier 2026 report `3fbff4c1ae8f` for 1 Jan to 13 Dec (163 rows). IBKR restated nothing.
- Dry run: 104 already imported (ISA 79, TRD 25) and **64 new** (ISA 54, TRD 10): the 59 reference rows plus 5 dated 15 Dec (ISA: EL dividend, its withholding tax, FXM; TRD: SNDK buy of 3, FXM). 0 adopted, deferred, review, rejected or held. No deferred FXM (no FX activity on 16 Dec). Controls passed: 604 data lines, 168 rows, FX exact (ISA −10.978051, TRD 56.354714). No ADR fee after the baseline.
- New assets, verified against IBKR's instrument records: EL = Estée Lauder Companies Class A (ISIN US5184391044, NYSE, USD); SNDK = Sandisk Corp (ISIN US80004C2008, NASDAQ, USD). Not the existing ELF asset.

*Step 4: backup and rollback.*
- Backup `backups/dev-pre-first-genuine-import-20261217T210339Z.dump` (SHA-256 `add7788029ae…`, read-only).
- Restore test, using the established procedure (`pg_restore --no-owner` as `postgres` into a scratch database, since dropped): the usual 31 errors, all Supabase platform objects. A first attempt without `--no-owner` gave 150 errors (ownership statements for Supabase's internal roles), not a backup fault. Identical to live: data in all 63 tables of every schema (including the authentication tables), everything in `public` (owners, grants, row-level security, policies), indexes, constraints, triggers and extensions. Not reproducible without the Supabase superuser: platform object ownership, platform default privileges, two extension functions and database-level settings. A superuser restore was not run; the user accepted the backup for this DEV import.
- **Rollback rehearsed** on a scratch database: one transaction empties the 12 `public` tables and reloads them from the backup in foreign-key order (`rollback-rehearsal/rollback-app-tables.sql`, run as `postgres`). After a simulated import it returned every `public` table and all 1,792 row hashes to the before-snapshot, with 0 differences outside `public`. Live use needs approval, with the DEV app stopped.
- Recorded separately as an infrastructure task (not HoldingsHub work): a full Supabase disaster-recovery rehearsal (`~/claude-infra-handoff/2026-12-17-lxc223-supabase-dr-rehearsal.md`).

*Step 5: assets.* The automatic lookup returned no name or currency for either ticker, so the user entered them manually on the import page: EL "Estée Lauder Companies" (stored without "Class A"; display label only) and SNDK "Sandisk Corp", both USD, price multiplier 1. Only `assets` changed (+2; the other 70 rows identical). The pre-confirm dry run with the real assets was identical to the Step 2 plan.

*Step 6: import.* The user confirmed in the browser: run `81281850…` **complete on the first attempt**, 64 inserted, 0 adopted, read-back 64 of 64, no transfers. Coverage `report_metadata`, **verified**, 2026-01-01 to 2026-12-16.

*Step 7: verification (read-only).*
- Only `transactions` (+64) and `import_runs` (+1) changed. All 1,792 earlier rows (including the 428 keys) are byte-identical; functions are unchanged.
- The 64 rows carry exactly the planned keys, are equal field by field to N1's adapter output, are dated 2026-09-28 to 2026-12-15 and have strictly increasing `created_at`.
- The verified import position (`importPositions`, verified only) is **2026-12-16** for both IBKR portfolios: the first broker-verified coverage. The four historical runs remain user-stated.
- The five other portfolios and the whole snapshot as at 25 September (all 7 portfolios and global totals) are unchanged. Global cash and share changes equal the IBKR changes. Global AMD base cost is not comparable because Definition B is not active globally for a ticker also held in a USD-base portfolio (ACCOUNTING.md §9).

*Step 8: reconciliation with the 16 December statements (agreed mixed-currency rule, §8; no tolerance).*

| | IBKR ISA STK | IBKR TRD STK |
|---|---|---|
| 1. Currency balances (25 Sep statement + N1 movements = 16 Dec statement) | GBP 589.311860, USD 0: equal | GBP 5.827465, USD 1,010.674185: equal |
| 2. HoldingsHub cash vs statement GBP + GBP cost of foreign cash | £589.31 = £589.31 (exact difference −0.000011, as at baseline) | £763.11 vs £763.39: difference −0.277262 = the approved items (−0.281261 ADR fees, +0.004000 IBKR side) and −0.0000007 rounding, as at baseline |
| 3. Revaluation | none | £34.655849 = IBKR's unrealised gain (6-decimal USD quantity) |
| Holdings | 16/16 quantities equal | 3/3 equal (SNDK 13, SOFI 100, WYNN 50) |

No new reconciling item arose. For information: native cost basis equals IBKR's for every holding except PLTR and POLB.L, which carry transferred cost basis. Both are unchanged by this import.

*Step 9: duplicate re-import of N1 (2026-12-18).*
- Before: DEV identical to the Step 7 state (all tables and the 1,856 transaction row hashes). Dry runs before and after the browser preview were identical (apart from timestamps): **168 already imported** (ISA 133, TRD 35); 0 new, adopted, deferred, review or rejected; no holds or hard stops.
- Browser preview: matched the dry run. Database unchanged (tables, row hashes, functions); the stored report is the same N1 file and no new store file was written.
- Confirm (user, once, approved): run `acf8339f…`, status **`nothing_new`**, 0 inserted, 0 adopted; coverage `report_metadata`, verified, 2026-01-01 to 2026-12-16; controls 604 lines, 168 rows, FX exact.
- After (read-only): only `import_runs` changed (5 → 6; the earlier 5 byte-identical). Transactions 1,856 (row hashes identical, none created), 492 source keys, 72 assets, functions unchanged. Accounting snapshots (current, and as at 25 September) byte-identical to the Step 7 snapshots. Verified import position still 2026-12-16 for both IBKR portfolios.
- Evidence: `dryruns/first-genuine-import/` (dry runs f, g) and `migrations/first-genuine-import/` (fp-8, fp-9, accounting-3), with SHA-256 sums.

**Native IBKR importer: ACCEPTED AND COMPLETE on DEV (2026-12-18).** Step 2 of the delivery sequence (§11) is closed on DEV. The next delivery step is not started and needs its own approval.

*Outstanding:*
- Operational validation, summer time (above): first v2 report generated 14 March–7 November 2027.
- Desirable (deferred): a second, differently dated overlapping report; the EL display name ("Class A" omitted); the UI and privacy items recorded for the v2 batch.
- PROD: untouched. Every PROD step (migrations, report store, account references, pre-C15 correction, baselines, adoption, assets, imports) needs its own approval.

## 17. Step 4: automated IBKR retrieval and ingestion (DEV)

**Design accepted in principle (2026-12-18)**, with the refinements below. Each implementation step needs its own approval. No database change, automated import or production change is approved by this record.

*Shape.* A scheduled job calls the same library as the manual import (`ibkrImport.ts` preparation, the planner, `confirmIngest` with origin `automated`, read-back). It is not a second pipeline. One job attempt:
1. Scope check: the configured owner and exactly the configured IBKR portfolios (the owner's IBKR-linked portfolios must equal that set; anything else stops).
2. Recovery first: an unfinished run id saved in the job state file is finished with the same id (never a second commit).
3. Skip rule: today is done only if an attempt today (IBKR date) produced an **OK binding reconciliation** and the **data fingerprint** (SHA-256 of every transaction and transfer row of the configured portfolios) is unchanged since. Coverage alone never skips.
4. Retrieve the v2 report and the control report in the same attempt; store both (protected report store).
5. Date alignment (below), then the existing preparation, plus a **clock check**: the v2 generation time must agree with the job's own request time.
6. Plan, then gates: plan ready; only already imported, new or deferred rows; no new assets, adoption, review items, holds, hard stops or security transfers; no held run; automation not paused.
7. **Projected reconciliation** before any write: the unchanged accounting engine, in memory, on the current rows plus the planned rows. Self-check every attempt: with no added rows it must equal the live figures exactly. A failure commits nothing.
8. Auto mode only: confirm (origin `automated`), read-back.
9. **Binding reconciliation** of the stored data; it must also equal the projection exactly.
10. Record (auto mode: on the run record; a `nothing_new` run carries a reconciliation when nothing was committed; automated stops are `failed` runs with a reason code), then notify.

*Modes.* `observe`: database access only through the read-only client (every write and database function call refused); filesystem writes only to the report store, job state file and log. `auto`: confirms runs that pass every gate.

*Reconciliation date and alignment.* Both reports are generated in the same attempt on the same IBKR (US Eastern) date. D is the control report's date (IBKR's last business day); D must be on or before the v2 end date and not earlier than the last reconciled date, otherwise "reports not aligned" (retried; notified only after the final attempt). Both sides use only rows dated on or before D; rows after D (weekends, holidays) are imported normally and fall into the next reconciliation. IBKR's control date decides business days, not a holiday calendar.

*Deferred FX rows.* An FXM day on or before D deferred by the finality rule (§5) is an itemised **timing item**, at the exact amount in the same v2 report. It must clear when the day becomes final; one still open after that is a mismatch. No other timing item is allowed.

*Interruptions.* Crash before commit: nothing written. Lost reply: same run id finished next attempt. Crash after commit, before binding reconciliation: the skip rule is not met, so the next attempt reconciles (any further rows are projected on top). Any manual import, CSV import, manual entry, edit or delete changes the data fingerprint, so the next attempt reconciles again. Concurrent manual import: existing owner lock and plan re-check. While paused the job still retrieves and reconciles but never commits; release is an explicit recorded action, even after a later passing reconciliation.

*Approved settings.* Rolling 365-day v2 window; separate control query; attempts at 13:00, 16:00 and 20:00 UK (provisional); a new reconciling item pauses automation until approved; automated stops recorded as failed runs.

*Notifications (Pushover).* No amounts or account identifiers. One message per condition per day. Exceptions: action needed, failure after the final attempt, mismatch or new reconciling item (paused), reports not aligned, held run, job crash (systemd OnFailure), no successful reconciliation for 3 days. Health: weekly message; Flex token expiry warnings at 30 and 7 days, then daily. Daily success messages only during supervision.

*Classification.* Essential: fetcher changes; control query and parser; projected and binding reconciliation; job runner (observe and auto); recording; notifications including weekly health and token expiry; held-run resolution and pause release; in-app banner; **"Preview latest retrieved report"** (promoted to Essential: you never download a report the job already has); systemd schedule, retries and lock; evidence-based acceptance; this record. Desirable: EOS second figure as a control; higher Pushover priority for a mismatch; the UI items deferred earlier. Out of scope: PROD, eToro automation, TypeScript fetchers, external monitoring or dashboards, automatic asset creation or transfer handling, option B fee valuation, any change to the accounting engine, planner or commit behaviour.

*Acceptance (evidence, not a fixed period).* Observe runs leave the database fingerprint unchanged and agree with an independent dry run; live runs covering at least: nothing new, new trades in both accounts (one in USD), a dividend with withholding tax, an FXM day deferred then final, a weekend span, a multi-day catch-up; events that do not occur naturally are covered by controlled tests and listed as such; first real automated confirms started by hand after a backup; controlled exception, recovery and duplicate tests (synthetic owners for anything that writes; simulated IBKR responses); every notification type received once without amounts or identifiers; manual paths unchanged.

*Trading 212.* Shared and broker-neutral: runner, skip rule, scope checks, gates, projection, recording, pause, notifications, schedule. Per broker: a fetch command, a prepare function (adapter), a reconciliation function (T212 warning-only until proven, §8).

*Sequence.* Step 0 preparation (accepted, below); Step 1 fetcher changes and Pushover sender (accepted 2026-12-18); Step 2 control parser and reconciliation (accepted 2026-12-18); Step 3 observe-mode runner and "Preview latest retrieved report"; Step 4 held-run resolution, pause release and banner (any migration presented first); Step 5 auto-confirm and controlled tests; Step 6 schedule and supervision; Step 7 acceptance and documentation.

**Step 0: preparation (read-only; ACCEPTED 2026-12-18).**
- *IBKR configuration (by the user).* HoldingsHub Export v2 period changed from Year to Date to Last 365 Calendar Days; nothing else changed. New Activity Flex query **HoldingsHub Control**: Cash Report (base-currency summary and currency breakout), FX Balances (summary), Open Positions (summary); both accounts by account number (aliases off); Last Business Day; CSV with header, trailer and column headers; date and time formats as v2. The original HoldingsHub Export query is untouched.
- *Configuration.* The two query ids (and the token expiry date, still blank) are in an owner-only file outside Git, entered by the user. The existing Flex credentials file is unchanged; only its token is used.
- *Retrieval (2026-12-18, one request each, read-only towards IBKR).* v2 `53d9d39e93e6`: period 2025-12-18 to 2026-12-17 (ends yesterday), 659 lines. Control `eb574ef75558`: date 2026-12-17, 50 lines, sections CRTT (Cash Report), POST (Open Positions), FXPO (FX Balances). Both generated 2026-12-18 10:16 US Eastern, matching the actual request times to the second (EST). Header and trailer records complete; both accounts listed by account number; no final line break (as v2).
- *Dry run of the v2 report (read-only client).* Verified coverage (`report_metadata`), controls pass (FX exact), **177 already imported** (ISA 139, TRD 38), 0 new, deferred, review or rejected, no holds. The exact FX totals differ from N1 only because the window now starts on 2025-12-18.
- *Reconciliation as at 2026-12-17 (agreed four-part rule, no tolerance).* DEV has no IBKR row dated after 2026-12-15 and the v2 report none on 16–17 December, so the Step 8 exact cash figures apply.
  - ISA: currency balances equal the 16 December statement exactly; HoldingsHub £589.31 = control £589.31 (exact difference −0.000011, as at baseline); no foreign cash; 16/16 quantities equal.
  - TRD: currency balances (GBP 5.827464773, USD 1,010.674184979) equal the 16 December statement exactly; HoldingsHub £763.11 against control GBP cash plus GBP cost basis £763.39: difference −0.277262 = the approved items, nothing unexplained to the penny; 3/3 quantities equal.
  - Control format facts for the parser: the FX Balances section includes a row for the functional currency (GBP), to be skipped; cost basis is negative; a currency with no balance has no Cash Report row, so it counts as zero only where Part 1 (movements) confirms it.
- *DEV unchanged.* All public tables, the 1,856 transaction row hashes and the database functions are identical to the Step 9 end state; no report-store file was written.
- Evidence (never committed): `dryruns/step0-automation/` (results, scripts, fingerprints, SHA-256 sums) and `reports/ibkr-flex/step0/`.

**Approved standing IBKR-side item: FX Balances quantity (2026-12-18).**
- *The discrepancy.* In the TRD account IBKR's FX Balances quantity for USD differs from its own Cash Report USD balance: 25 Sep 2026 1,830.990074 vs 1,830.990068479 (**+0.000005521 USD**); 16 Dec and 17 Dec 2026 1,010.674191 vs 1,010.674184979 (**+0.000006021 USD**). It is internal to IBKR's figures; HoldingsHub has no part in it.
- *Its exact effect (17 Dec).* Part 3 (revaluation): control base ending cash − (GBP cash + GBP cost basis) = 32.634496880 against IBKR's unrealised FX 32.634501354, difference **−0.000004474**. This equals exactly: (Cash Report USD − FX Balances USD) × close 0.78185 = −0.00000470751885, plus IBKR's stated rounding of the FX Balances value to 6 decimals (+0.00000023335) and of the base ending cash to 9 decimals (+0.00000000017). Checked identities: FX Balances value = quantity × close, rounded to 6 decimals; base ending cash = GBP + USD × close, rounded to 9 decimals.
- *Decision (user, 2026-12-18).* Approved as a standing, automatically itemised IBKR-side item, under three conditions:
  1. every run explains the Part 3 difference **exactly** by that day's quantity discrepancy plus IBKR's stated rounding; no tolerance;
  2. the quantity discrepancy and its calculated effect are recorded separately on every run;
  3. automation pauses on any **change** in the discrepancy that is not explained. This applies on every day, including days with USD movements: a change must be explained from the broker's records. Until a method of explaining changes has been established from evidence and approved (Step 2), any change pauses automation.
- It is not a general rounding tolerance, it does not apply to Part 2 or to any other account or currency, and no HoldingsHub financial value changes.

**Step 1: fetcher changes and Pushover sender (ACCEPTED 2026-12-18, on DEV).** No database, application code or configuration change.
- *`tools/broker-retrieval/ibkr_flex_fetch.py`.* Feasibility mode unchanged (original query id from `ibkr-flex.env`, evidence folder). New automation mode `--role v2|control`: token from `ibkr-flex.env` only, query id from the owner-only `ibkr-flex-queries.env`; the report must begin with a BOF record naming the expected query, otherwise nothing is saved; a report containing the token is refused; `--out-dir` must be an existing owner-only real folder (default `reports/ibkr-flex/<role>/` in the evidence store); exclusive create, fsync, read-only 0400; `--json` result line (path, SHA-256, size, lines, request and receipt times; or kind, code, message). Exit codes: 0 saved, 75 temporary (network, timeout, HTTP 5xx/429, IBKR busy or still generating), 2 permanent (configuration, token or query rejected, wrong report). The feasibility mode now uses the same codes (previously 1).
- *`tools/notify/`* (new): `pushover_notify.py` sends only messages from a fixed catalogue (18 events covering every notification type in this section); the only variable parts are the broker (IBKR/T212), a date and a day count, all validated, so no amount, account identifier or report content can appear. Credentials only to `https://api.pushover.net` in the request body; 3 attempts for temporary failures; `--dry-run`, `--json`; same exit codes. `set-pushover-credentials.sh` stores the token and user key with hidden input (600 file in a 700 folder). De-duplication belongs to the job (Step 3).
- *Tests (synthetic, no network).* `tools/broker-retrieval/tests/run_tests.py` 91 (52 before + 39 new, in-process fake network: success, polling, every exit-code class, query-name and token refusals, URL safety, folder and file permissions, secret scrubbing, feasibility mode unchanged). `tools/notify/tests/run_tests.py` 56 (catalogue content rules, argument validation, retries, refusals, host check, scrubbing, CLI, credential script). 16 deliberate breaks of the safeguards were each caught (three only after tests were added for the defensive second layers).
- *Live checks.* `--role v2` and `--role control` each saved the expected report (exit 0, JSON result; read-only towards IBKR). A dedicated Pushover application "HoldingsHub" was created by the user and its credentials stored with the script; one `test` notification was sent (accepted by Pushover) and received on the user's phone from HoldingsHub (2026-12-18).

**Finding (Step 1 live check): IBKR re-serves a report already generated that day.** Requests at 15:32 and 15:36 UTC returned files byte-identical to the 15:16 retrievals (same SHA-256), including the BOF generation time 10:16 US Eastern. Consequences, for decision before Step 3:
- The accepted **clock check** ("generation time agrees with the request time") would wrongly fail every later attempt on the same day. Proposed amendment: the generation time (converted from US Eastern) must not be later than the receipt time (never in the future), its US Eastern date must be after the period end (existing rule), and the gap between generation and receipt is recorded on every attempt. The summer-time validation (§16) is then made on the first freshly generated summer report of a day, where the gap is seconds: a wrong offset would show the report an hour in the future (refused) or an hour old.
- A re-served report is the same evidence as the first one (same SHA-256, already in the report store), so retries later in the day can recover from retrieval or database failures but cannot obtain fresher broker data. The attempt times (from 13:00 UK, 08:00 US Eastern) are after IBKR's overnight processing; any doubt about a report generated too early is covered by the existing complete-days and FXM-finality rules. Whether IBKR regenerates on a later day only, or after some interval, is to be observed during supervision.

**Decision (user, 2026-12-18): amended clock check approved, with conditions.** Step 1 accepted in principle; final acceptance and commit after the live Pushover test.
- The completed-period and freshness safeguards stay mandatory: the period must end before today (US Eastern), the report must be generated after the period's last day, and the generation time must never be later than receipt.
- A **re-served (cached) report must never be treated as freshly generated.** Each retrieval is classified and recorded as *fresh* (SHA-256 not previously stored and generation-to-receipt gap within minutes) or *re-served* (SHA-256 already stored, or generated earlier than this attempt). Only a fresh report can serve as clock or summer-time evidence. A re-served report is still the same broker evidence for import and reconciliation, and is recorded as such.
- **Summer-time validation remains outstanding** until positively verified on a fresh summer report (§16, from 14 March 2027).

**Step 2: control-report parser and automated reconciliation (approved 2026-12-18; ACCEPTED 2026-12-18, on DEV).** Library code and tests only: no database change, no import, no schedule; nothing calls it automatically yet (Step 3).
- *Control report* (`adapters/ibkrControlReport.ts`). Strict reader of **HoldingsHub Control**: exact query name; one day D (from = to); valid generation time; per account the sections CRTT, POST, FXPO in that order with exact column headers; section row counts match their EOS records; every row belongs to its account; exactly one base-currency summary; unique currency, position and FX rows; every date equals D; currency rows carry no FX translation amount; position side agrees with the quantity's sign; one functional currency; plain numbers only; nothing after EOF (one final line break tolerated). Anything else stops with an `IBKR.Control…` code. Amounts are kept as text (exact).
- *Reconciliation* (`adapters/ibkrReconcile.ts`, pure; IBKR-specific). Account identity: the control, v2 and linked account sets must be identical. Freshness and alignment: generation times valid and never in the future; both reports generated on the same IBKR (US Eastern) date, today; the control generated after D, D before today, D on or before the v2 end date and not before the last reconciled date; the v2 report must reach back to the day after the anchor and after the approved items' scan date. Then per account, the agreed four-part rule, with exact decimal arithmetic (`decimal.ts`) and no tolerance:
  1. *Currency balances.* Anchor balance + IBKR movements in (anchor, D] must equal the control's ending cash exactly, and the control's own starting cash + D's movements must equal it too. A currency without a Cash Report row counts as zero only when the movements confirm it. Movements not evidenced inside the span (conversion with commission, other currency pairs, cash transfers, cash corporate actions, a second foreign currency) are a mismatch. The foreign leg of a currency conversion is rounded to 8 decimals, as IBKR settles it (the genuine ISA USD rebuilds exactly with this rule and misses by 0.000000011 without it).
  2. *Base cash, to the penny.* Target = CRTT base ending cash + GBP cost basis of foreign FX Balances rows; plus itemised items; must equal the engine's penny figure. The engine figure must equal the exact (unrounded) HoldingsHub cash rounded to the penny (cross-check); the full unrounded residual is recorded.
  3. *Revaluation, exactly.* IBKR's identities (FX value = quantity × close to 6 dp; unrealised = value − cost; base ending cash = GBP + foreign cash × close to 9 dp) must hold, and the difference must equal the FX quantity discrepancy × close plus IBKR's stated rounding. The discrepancy and its effect are recorded; an unapproved discrepancy, or any change from the approved or previous value (including disappearing), is a new item and pauses.
  4. *Itemised items.* The approved items (`adapters/ibkrReconcilingItems.ts`, keyed by portfolio import name); deferred FXM days on or before D as timing items at their exact amounts (any other deferred row on or before D is a mismatch); and new late-posted Forex P/L items detected from IBKR's records (the ADR-fee mechanism: a non-trade Forex P/L line posted after its date, matched to exactly one cash transaction; amount = Amount × cash-transaction rate + proceeds), which pause until approved. Over the archived reports 2021–2026 the detector finds exactly the six approved ADR items.
  - *Holdings.* Every open position resolved to its HoldingsHub ticker by the import's own rule (aliases included); quantity and currency equal exactly, in both directions.
  - Status order: ok < new item < mismatch < not aligned < invalid.
- *Projected and binding* (`ledgerProjection.ts`, broker-neutral; `ibkrReconciliation.ts`). The unchanged accounting engine (`getPortfoliosWithHoldingsAndCash`) runs on an in-memory, read-only snapshot of the configured portfolios plus the planned rows built by `buildCommitRows`. Self-check: with no added rows the snapshot must equal the live engine exactly, else stop. Exact cash = decimal sum of the engine's per-row rule (`applyCashTxn`). The plan comes from the existing preparation through the read-only client (`planIbkrReportReadOnly`, the only addition to `ibkrImport.ts`). Binding: a fresh snapshot of the stored data, reconciled, and compared with the projection; any difference is a mismatch.
- *Decisions (user, 2026-12-18).*
  - **Penny rule retained.** Part 2 compares to the penny as agreed; the full unrounded residual is recorded on every run. No general tolerance. Differences cannot accumulate unnoticed through daily rebasing: Part 2 always compares the whole HoldingsHub ledger with IBKR's absolute balances on D, never relative to the previous run; the anchor is used only by Part 1, which is exact. The residual history makes any drift below a penny visible (Step 3 records it, with its change since the last reconciled run, on each run). Observed: TRD −0.000000693 (25 Sep 2026) → −0.000000839 (17 Dec 2026); ISA −0.000010163 → −0.000011075.
  - **Exact ADR item values approved** (§16 table updated, totals reconciled there).
  - **Automation starting point:** the independently reconciled 16 December 2026 Activity Statements (SHA-256 prefixes ISA `5eb00347d70b`, TRD `fce7f195d2da`); their currency balances equal the 17 December control report's starting cash exactly.
  - **Historical discrepancy documented, not investigated or adjusted:** rebuilding ISA GBP from the 25 September 2026 baseline statement through 17 December (119 movements) gives 589.311859818 against the control's 589.31185981, a difference of **£0.000000008**. It is below every reported precision, does not affect any HoldingsHub value, and does not arise from the 16 December starting point.
  - **Safe pauses retained:** an overnight-session trade dated before its trade date makes that day a mismatch; a future ADR fee is a mismatch for the days before IBKR posts it, then a new item awaiting approval. Both pause automation.
- *Evidence (genuine reports v2 `53d9d39e93e6` and control `eb574ef75558`, D = 2026-12-17; DEV read only).*
  - Projected from the 16 December statements: OK. 177 already imported, 0 new. TRD: GBP 5.827464773 and USD 1,010.674184979 exact; HoldingsHub £763.11 = 5.827464773 + 757.561114646 − 0.2772609 (residual −0.000000839); Part 3 −0.000004474 = −0.00000470751885 (quantity) + 0.00000023335 (6 dp) + 0.00000000016885 (9 dp); discrepancy 0.000006021 unchanged. ISA: £589.31 (residual −0.000011075). Holdings 3/3 and 16/16. Binding: OK and equal to the projection.
  - In-memory copy of DEV as before the first genuine import (DEV minus N1's 64 rows): projected OK with exactly 64 new rows and no write; committed in memory (`confirmIngest`, origin automated); binding OK, equal to the projection, and equal to the genuine DEV figures. A tampered commit (one dividend +0.01) was held at read-back and the binding reported the difference.
  - Deliberate discrepancies, all detected: control USD cash +0.000001; control GBP cash −0.01; FX Balances quantity changed; cost basis +0.02; unrealised +0.000001; one AMD share more at IBKR; an old £75 dividend deleted in HoldingsHub; an extra AMD sale in HoldingsHub; HoldingsHub cash +0.004. HoldingsHub cash +0.003 was not detected (still £589.31; residual +0.002988925): the penny rule, retained by decision above.
  - Tests (synthetic): control reader 30, reconciliation 40, projection and binding 12. Full suite (excluding `tests/integration`) 1,437 passed; `tsc` clean; build in a scratch copy without `.env.local` succeeded with the existing warnings only.
  - DEV unchanged: public tables, the 1,856 transaction row hashes and the database functions identical before and after.
  - Evidence (never committed): `dryruns/step2-reconciliation/` (scripts, outputs, fingerprints, RESULTS, SHA-256 sums).

**Step 3: observe-mode runner and "Preview latest retrieved report" (approved 2026-12-18; FUNCTIONALLY ACCEPTED 2026-12-18 after the browser check, on DEV; presentation to be redesigned in Step 4).** No database change, migration, schedule, notification, automatic confirmation or production change.
- *Runner* (`src/lib/ingest/ibkrObserve.ts`, broker ingestion library; `tools/ibkr-automation/observe.ts`, command line). One attempt: scope (the configured owner; the owner's IBKR-linked portfolios must be exactly the configured ones, by id and import name, checked again against the portfolios the plan used); no held run; data fingerprint (SHA-256 of every transaction and linked transfer row of those portfolios, `dataFingerprint` in `ledgerProjection.ts`); the unchanged projected reconciliation from the accepted 16 December starting point (`IBKR_RECONCILIATION_START`, with the accepted Step 2 residuals); data fingerprint again (must be identical); gates; proposed outcome. Database access only through the read-only client. Any error is a stop.
- *Gates recorded on every attempt:* scope, no held run, reports prepared, plan ready, only already imported / new / deferred rows, no holds / hard stops / review items, no security transfers (TIN/TOT), engine self-check, projected reconciliation, data unchanged during the attempt. "Automation not paused" is recorded as not evaluated (no pause state before Step 4).
- *Proposed outcome:* `would_import` (n rows), `would_record_nothing_new`, `would_pause` (only when a new reconciling item is the sole failure), `would_stop` (with reasons, including `reports_not_aligned`). Every record states `mode: observe`, `binding: false`, `imported: 0`, `importRunId: null` and the observe notice: a projection, never an import or binding reconciliation, never moves the starting point, never satisfies the skip rule.
- *Recorded:* reconciliation date D; both reports' SHA-256, header, request and receipt times and retrieval class (*fresh* only when fetched by this attempt, not stored before and generated during the request; otherwise *re-served*, *replayed file* or *unknown*), with the generation-to-receipt gap; plan counts and fingerprint; full unrounded Part 2 residuals with the change since the last accepted reconciliation (Step 2, D 17 Dec) and since the previous observe run; the FX Balances quantity item; data fingerprints; the complete projected reconciliation. Files: one read-only record per attempt and one log line, in an owner-only state folder outside Git (`~/holdingshub-automation/ibkr/`); configuration `~/.config/holdingshub-dev/ibkr-automation.json` (owner-only). Account numbers are masked in everything written.
- *Live retrieval* reuses the accepted fetcher; both reports go to the protected report store. *Replay* of existing files stores nothing.
- *"Preview latest retrieved report".* After a live attempt the v2 report is recorded as the latest retrieved report (`latest-ibkr-v2.json` in the report store: SHA-256, receipt time, retrieval class, generation time, period; replaced atomically; read only if a plain owner-only file naming an intact stored report). Import page, IBKR Flex type: a button beside Preview Import (no file needed) calls the new route stage `preview_latest`, which previews that stored report exactly like an upload and shows when and how it was retrieved. Asset creation, stated-coverage reliance and **Confirm stay the existing manual steps**; nothing is confirmed automatically. A repeat preview (after a tick-box change or asset creation) names the same report and is refused if a newer one has been retrieved meanwhile. Manual upload, preview and confirm are unchanged.
- *Owner only (amendment approved 2026-12-18).* The latest-retrieved record names its owner (the configured owner's user id, written by the runner); a record without a valid owner is refused by the store. `preview_latest` first verifies the signed-in user with the auth server (`auth.getUser()`; a session that cannot be verified, or whose verified user differs from the session, gets 401 before the record is read), then serves only that owner. Any other signed-in user, an owner-less, damaged or unsafe record, and "none retrieved" all receive the identical reply (404, "No automatically retrieved report is available."): no content, no metadata, no sign that a report exists; the reason for a refused record is logged on the server only. The 409 "newer report" answer is given only to the owner. Verified on DEV: the record written before the amendment (no owner) was refused, then refreshed by a live observe run (owner = configured owner; same outcome and figures); an unauthenticated request to the running server got 401. Tests: unauthenticated, unverified session, authenticated non-owner (with and without the report's fingerprint), missing owner reference (owner included), unsafe record, owner preview and owner 409. 7 further deliberate breaks of these checks each caught.
- *Recorded, not changed (pre-existing):* the rest of the application, including the other import-broker stages, identifies the user with `auth.getSession()` (session cookie, not verified by the auth server); only `preview_latest` (and the settings page) uses `auth.getUser()`. Changing that application-wide is a separate decision.
- *Evidence (genuine reports, DEV read only; `dryruns/step3-observe/`).*
  - R1 replay of v2 `53d9d39e93e6` + control `eb574ef75558`: `would_record_nothing_new`, every gate passed, D 2026-12-17, 177 already imported, residuals TRD −0.000000839 and ISA −0.000011075 (change since accepted 0), FX quantity item 0.000006021 unchanged. Equal to the accepted Step 2 result and to an independent dry run of the same v2 report (177: ISA 139, TRD 38).
  - R2 live: IBKR returned the same two reports again (same SHA-256), correctly classified **re-served** (generated about 94 minutes before receipt), same outcome and figures; both stored; v2 recorded as latest retrieved. The latest-retrieved preview path on DEV (read-only) gave a normal confirmable preview (ready, 177 already imported).
  - Deliberately unsuccessful, all `would_stop` with the right reason: reports swapped (`IBKR.ControlWrongQuery`); older v2 N1 with today's control (`reports_not_aligned`: generated on different days, control after v2 end); control USD cash +0.000001 (`reconciliation_mismatch`: Part 1, Part 3, FX quantity changed); truncated v2 (`IBKR.TruncatedReport`); configuration with one portfolio (`scope`); control with another account number (`reconciliation_invalid`: account identity); control generated the previous day (`reports_not_aligned`). FX Balances quantity changed consistently: `would_pause` (new item only).
  - DEV unchanged: public tables, the 1,856 transaction row hashes and the database functions identical before and after all runs. No full account number in any record, log or the latest-retrieved record.
  - Tests (synthetic): observe 26, report store pointer 5, route 8, page 3. Full suite (excluding `tests/integration`) 1,479 passed; `tsc` clean; lint of changed files equal to HEAD, new files clean; build in a scratch copy without `.env.local` succeeded with the existing warnings only. 16 deliberate breaks of the safeguards each caught (three only after tests were added; one exposed that `\b`-based masking missed an account number followed by an underscore, fixed).
- *Not in Step 3 (later steps):* notifications, job state for recovery and the skip rule, pause and held-run resolution, lock, schedule, auto mode.
- *Browser acceptance (2026-12-18).* Functionality correct for the owner. Database afterwards: transaction row hashes and functions identical; tables identical except one `fx_rates` row for 2026-12-18 (the dashboard's existing daily FX cache, written when the dashboard was opened). The user found the presentation too verbose, inconsistent in date formats and unsuitable for mobile, and set the standing UX requirements below.

**Standing HoldingsHub UX requirements (user, 2026-12-18).** These apply to every page in scope; they are not an application-wide redesign. (1) Mobile-first. (2) User-facing dates DD-MM-YYYY; times normally in UK local time. (3) Compact status tags, meaningful icons, concise summaries. (4) Technical explanations and diagnostics in expandable sections. (5) Exceptions prominent, and only when relevant. (6) Report validation, financial reconciliation and import completion clearly distinguished. (7) Existing safety controls and accounting behaviour preserved.

**Step 4 scope (amended 2026-12-18):** held-run resolution, pause release and the in-app status banner (any migration presented first), plus a **focused redesign of the import page** to the requirements above. The layout is presented for approval before implementation.

**Step 4 import-page layout: APPROVED IN PRINCIPLE (user, 2026-12-18), with refinements.** Mobile-first single column; automatic-import card; upload card; preview with stage tags, compact count chips and collapsed details (rows, report checks, coverage, technical); exception cards only when relevant; exception-only app banner. Refinements:
1. The main summary shows the **reporting date** (the reconciliation/report date); the rolling 365-day report range is shown only in the expandable details.
2. Four distinct states, never conflated: **Validated** (report checks), **Projection passed** (projected reconciliation), **Reconciled** (binding reconciliation of stored data) and **Imported**. A projected reconciliation is never labelled as a completed reconciliation.
3. On the automatic-import card the **latest successful (binding) reconciliation date** is the primary information.
4. No "Confirm & Import (0 new)": where a confirm with no new rows only records the report (and advances coverage), the button reads **Confirm report**; every existing confirmation safeguard is kept.
5. The HoldingsHub CSV flow gets the same visual treatment, with no change in behaviour.
6. Existing theme colours and Lucide icons only, through reusable styling components (no hard-coded colours scattered through pages).
7. The status banner is exception-only; "overdue reconciliation" takes weekends and holidays into account.
No wider application redesign. Step 4's functional design (pause handling, held-run resolution, status management) is presented for approval before implementation.


**Step 4 functional design: APPROVED (user, 2026-12-18)**, including: pause applies to both IBKR portfolios together; overdue warning after three business days using the established calendar rules (weekends, UK and US market holidays excluded). DEV-only migration and a controlled pause test approved, following the verified backup and rollback procedures. Refinements: (1) a simple manual Pause/Resume control is Essential; (2) held-run resolution verifies that the cause has been corrected wherever possible, and a note alone never bypasses an unresolved financial discrepancy; (3) reconciling-item approvals are bound to the exact, explained item, approval and resume are one atomic decision, and every later import still passes every reconciliation and safety check; (4) resume never relies on a stale successful reconciliation if the data has changed since; (5) the approved mobile-first layout is implemented. Deferred: the decision-history screen and the never-reimport option. No automated confirmation, scheduling or production change.

**Step 4: pause, resume, held-run resolution, status and import-page redesign (ACCEPTED 2026-12-18 after browser and iPhone checks, on DEV).**
- *Database (DEV only; migration `20261221090000_automation_decisions`).* Add-only table `automation_decisions` (pause / resume / resolve_held_run; actor job or owner; reason code; note; details). Every pause and resume names the decision it follows: one successor per decision and one first decision per user and broker (unique indexes), alternation and "first is a pause" (trigger), so a stale or simultaneous resume is refused by the database itself. Updates, deletes and truncation are refused. Only the server (service role) can read or insert; RLS on. `import_runs` gains status `resolved` (final; never moves the import position; no longer blocks) with `resolved_at` and `resolution_note`; function `resolve_held_run` resolves a held run and records the decision in one transaction. Applied after a restore-verified backup and a rehearsed rollback (apply → rollback → fingerprints identical → re-apply); 37 database checks pass inside a rolled-back transaction.
- *Pause.* The automation (Step 5) or the owner records a pause; the observe runner now evaluates "automation not paused" (a pause makes auto mode stop with nothing imported). Owner pause: optional note; refused if the state changed since the page read it.
- *Resume (atomic, never stale).* Resuming always re-runs the check now: the current HoldingsHub data plus the latest stored IBKR reports (SHA-256 re-verified), through the unchanged accounting engine, requiring every financial gate (scope, reports prepared, plan ready, no holds/review items, engine self-check, projected reconciliation OK, data unchanged during the check). A note is required. If the check finds items needing approval (a new late-posted Forex P/L item; a new or changed FX Balances quantity difference), the owner must approve exactly that set (by fingerprint); the check then runs again with those approvals applied and must pass with nothing else outstanding and the same reports. The resume decision stores the check's evidence (reports, reconciliation date, data fingerprint) and the approved items in the same row, so approval and resume are one write. An approval matches only the same portfolio, detection id, date and exact amount (or replaces only that portfolio/currency FX value); anything else still fails.
- *Held-run resolution (verified).* Only `readback_mismatch` and `transfer_row_deleted` can be resolved here. "Check now" re-reads the run's expected rows: for a read-back hold every row must again read back exactly as planned; for a deleted-transfer hold only the deleted transfer rows may be missing; no transfer row may be unlinked; and when the run's portfolios are in the automation's scope the live reconciliation must pass. A deleted-transfer hold outside the automation's portfolios cannot be verified financially and is refused. Resolution needs a passing verification and a note; the verification is stored with the decision.
- *Status and banner.* The observe runner writes an owner-only status record (`automation-status-ibkr.json`: mode, scope, last attempt, last projection passed, latest report SHAs). Overview, banner and controls are shown only to the automation's owner (verified with the auth server on every request); held runs to the user whose run it is. Banner exceptions only: held import (blocked), paused, a failed attempt (after the final attempt of the day or once the UK day has passed), overdue (auto mode only; three business days).
- *Import page (approved layout).* Reusable components (`src/components/ui/status.tsx`: status tags, count chips, cards, exception cards, collapsible details, stage tags, mobile action bar) using existing theme tokens and Lucide icons; "needs attention" uses the theme amber (added in the final refinements). Dates DD-MM-YYYY and UK local time (`src/lib/ui/dates.ts`). IBKR preview: reporting date in the summary (range in details); stage tags Validated / Projection passed / Reconciled / Imported kept distinct (an upload shows no projection and "Not reconciled"; a retrieved report shows "Projection passed" only for the exact report the automation projected); non-zero count chips; rows, report checks, coverage and technical details collapsed; review items, holds and blocks as exception cards; "Confirm report" instead of "(0 new)"; the main action in a sticky bar on phones. HoldingsHub CSV: same visual treatment, no behaviour change. Automatic-import card: latest binding reconciliation date first ("Not yet reconciled automatically" until Step 5), projection passed, last attempt, Pause…/Resume… and Check now.
- *Evidence.* 1,533 tests passed (full suite excluding integration); new tests cover decisions, calendar (including Christmas and Easter), status record, controls, route and UI; 16 deliberate safeguard mutations caught; one more survived on its own because a second, independent guard still refused, and was caught with both guards removed; build OK; a live observe run (would record nothing new, reconciled as at 17-12-2026, residual change 0); controlled job pause recorded for the owner on DEV and honoured by the observe runner; DEV transactions and functions identical throughout. Evidence: `~/holdingshub-evidence/migrations/step4-automation/`.
- *Browser acceptance (user, 2026-12-18): passed.* The controlled pause was released in the browser (the resume stores its passing check, as at 17-12-2026); the latest report preview showed 177 already imported and no new transactions. Only the expected two `automation_decisions` rows changed during the tests; transactions, functions and all other tables identical.
- *Final UI refinements (user, 2026-12-18).* "Preview latest report" moved into the automatic-import card; wording "Pre-import checks passed" (was "Projection passed"), "No new transactions", "Last checked", "Automatic reconciliation pending"; a reusable amber warning colour in the central theme (`--color-tamber`, `--color-tamber-bg`, light and dark) for "needs attention"; "Not imported" shown only while new transactions await import; pre-import checks shown only for a retrieved report; repeated explanatory text removed; technical details collapsed by default. Safeguards unchanged (all mutations still caught).
- *Acceptance (user, 2026-12-18).* Mobile layout confirmed satisfactory on an iPhone; Step 4 accepted. Final DEV verification: fingerprints unchanged since the browser tests; against the pre-Step-4 state, transactions identical and the only differences are the approved migration objects and the two test decisions. Step 5 (automatic confirmation) not started; production untouched.

**Step 5 plan: APPROVED (user, 2026-12-22) with refinements.** Automatic confirmation, pre-import (projected) and post-import (binding) reconciliation, duplicate prevention, pause enforcement, interruption recovery, concurrency protection and notifications, reusing the importer, accounting engine and reconciliation unchanged. Refinements: (1) pause enforcement is Essential and atomic, using the existing database lock (migration presented separately); (2) an import that completes without a recorded binding reconciliation is recovered and reconciled before any further import, never silently discarded, and never moves the reconciled baseline; (3) the skip rule needs the expected completed IBKR reporting date, a successful binding and an unchanged fingerprint of all accounting data; (4) the pre-import reconciliation must still be valid at the moment of commit, including concurrent changes that would not alter the plan; (5) conditions needing the owner notify promptly; final-attempt notifications only for retryable failures. Migration approved on DEV only (2026-12-22) with: protection of new rows (transfers, aliases) as well as edits and deletes; a fingerprint covering every accounting input (including price multipliers and any exchange-rate data the reconciliation uses); a run whose data changes between confirmation and binding stays unreconciled; the fingerprint function respects ownership and access; manual import unchanged. No genuine automatic import against the owner's account, scheduling, production change, commit or push.

**Step 5: automatic confirmation, binding reconciliation and recovery (ACCEPTED 2026-12-22, on DEV).**
- *Database (DEV only; migration `20261222090000_automation_commit_guard`).* `ledger_fingerprint(user, portfolios)`: SHA-256 of every input the accounting engine and the projection read: the portfolios (owner's given or IBKR-linked), their transactions (all columns), linked transfers, all assets (including `price_multiplier`, status, resolved ticker) and all asset aliases. Service role only; refuses portfolios the user does not own. `fx_rates` is deliberately not included: the engine and projection never read it (the in-memory snapshot refuses any other table); the reconciliation uses the control report's own rates; and FX rates only fill values of new rows, which the plan fingerprint already binds. `ingest_commit` gains a 7th parameter, the automation guard, required for and only for automated runs: under the owner lock it locks portfolios, transfers, assets and aliases (SHARE mode: new rows wait too) and the scope's transactions, then refuses (HH409, nothing written) if automation is paused (`automation_paused`), if a pause or resume was recorded after the check (`automation_state_changed`) or if the fingerprint differs from the one the projection used (`ledger_changed`); it records the fingerprint before and after the commit on the run in the same transaction. Recording a pause or resume now takes the same owner lock. Manual runs pass no guard and are unchanged. Applied after a restore-verified backup, trial apply, rehearsed rollback (fingerprints identical to before) and re-apply.
- *Attempt (`src/lib/ingest/ibkrAuto.ts`).* Preflight: expire abandoned runs; stop if an automated run is still started; recover every unbound automated run (oldest first); then the skip rule. Attempt: the unchanged Step 3 observe checks (scope, held runs, pause, fingerprint, projected reconciliation, every gate); a projected mismatch or new reconciling item records a job pause (following the decision it saw) and imports nothing; any other failed gate stops; the reconciliation date may not go back before the last OK binding. Then the in-flight run id is written by the job before the commit, and the same confirm as a manual import runs (`confirmIngest`, read-back, transfers) with the guard. Then the binding reconciliation on the stored data, accepted only if the fingerprint equals the commit's recorded "after" value before and after the read; it is written once on the run (`reconciliation.binding`), and only status OK counts as reconciled. A mismatch or new item after import records the binding and pauses. If the data changed between commit and binding, no binding is written: the run stays unreconciled and blocks further imports until recovered.
- *Recovery.* An unbound run is finished (transfers) and reconciled against its own stored reports as at its own attempt time. If its data is exactly as committed, the stored figures must also equal its stored projection. Otherwise its own rows must still read back exactly as committed, and the whole ledger is reconciled as it now is (projection comparison recorded as not applicable). Failure (rows altered, reports missing, data changing during recovery) keeps the run unbound, stops all automatic imports and notifies at once; nothing is discarded.
- *Skip rule.* An attempt is skipped only when the newest OK binding is for the expected completed reporting date (last business day before IBKR's today, weekends, UK and US holidays excluded) or later, rests on a control report generated today, and the current fingerprint equals the one it reconciled.
- *Notifications.* Needs the owner, sent at once: mismatch, new reconciling item, held run, access rejected, report refused, new asset, security transfer, coverage gap, review items, recovery failed, unexpected conditions. Retryable, only after the day's final attempt: temporary retrieval failure, reports not aligned, data changed during the attempt, guard refusals other than pause, deadlock, run in progress, unverified status. Pause itself: silent (notified when recorded). At most one message per event per UK day. New catalogue events `attempt_failed` and `recovery_failed`. The status record gains an optional `reportNow` flag so the banner shows owner-needed conditions at once.
- *Job (`tools/ibkr-automation/run.ts`).* Runs only with `--auto` and `"autoConfirm": true` in the owner-only configuration; single instance through a kernel lock on `<stateDir>/job.lock` (released on exit or crash); job state file (in-flight run, notification de-duplication) written atomically, owner-only; `--dry-notify`; `--final-attempt`; daily success message only with `"dailySuccess": true`. Shared helpers moved unchanged from `observe.ts` to `common.ts` (observe behaviour identical). Not scheduled.
- *Comparison fix found by the DEV database check.* Figures read back from the database (jsonb) have their keys reordered, which made the projection comparison report identical figures as different on recovery. `compareFigures` now ignores key order (values and list order still compared exactly); no effect on figures compared in memory.
- *Evidence.* 1,563 tests passed (full suite excluding integration), including 27 new auto-mode tests on the fake database; 13 deliberate safeguard mutations caught (one survived on its own because the database filter still refused, and was caught with both removed). DEV database: guard checks (rolled back), concurrency checks (21: every kind of write, including new transfers and aliases, waits behind a guarded commit; a write just before it makes the commit refuse; deadlock detected and rolled back), the new synthetic-owner auto-mode check (23, through the real API), and the existing foundation, adoption, decisions, import-name, runs, IBKR and CSV checks (CSV including the end-to-end manual import through the local app) all pass. Build OK. The job's refusals and lock checked; no genuine automatic import, retrieval in auto mode, schedule, commit or push. DEV data identical to before the migration. Evidence: `~/holdingshub-evidence/migrations/step5-automation/`.
- *Acceptance preparation (2026-12-22, evening).* DEV unchanged since the morning checkpoint (fingerprints identical). A fresh backup of the current (post-migration) DEV database was taken and restore-verified (identical). A live observe run retrieved fresh reports (v2 `dd6086d82e54`, control `4ffc8b8d6523`): reconciliation date 21-12-2026 (the expected completed reporting date), all 11 gates passed, 177 already imported and 0 new, projected reconciliation OK with no issues or new items, residuals unchanged (ISA −0.000011075, TRD −0.000000839 GBP), FX Balances quantity item unchanged; no database change.
- *Controlled automatic attempt (user-approved, 2026-12-22; notifications in dry-run mode).* `"autoConfirm": true` was set temporarily and one attempt run: run `8014fee4-5a13-4017-9bee-50c41584f829`, automated, **nothing new** (0 inserted); binding reconciliation **OK as at 21-12-2026**, equal to the projection, on the data exactly as committed, no issues; both portfolios pass cash movement, cash plus cost basis and holdings (ISA 16, TRD 3); ledger fingerprint before = after = binding fingerprint; in-flight record cleared; no recovery state left. A second attempt was **skipped** by the preflight (no retrieval, no new run). Afterwards: 1,856 transactions with an identical content checksum; import runs 6 → 7 (the only database change); decisions, other tables and functions identical. The configuration was restored (no `autoConfirm`) and auto mode refuses again.
- *Acceptance (user, 2026-12-22).* Step 5 accepted on DEV. **Outstanding (Essential, before relying on automation): a supervised test of genuine new transactions** — the first automatic import that actually inserts rows from the owner's IBKR activity, watched and verified (rows, binding reconciliation, read-back), since row insertion by auto mode is so far proven only on synthetic data. Also outstanding: Step 6 (schedule, real notifications, token-expiry date) and promotion to production (both migrations `20261221090000` and `20261222090000` plus the Step 4 and 5 code), each needing separate approval.
- *Known limits (recorded, not built).* A run that can never be recovered (its own imported rows deliberately changed) stops automation until a developer resolves it; there is no owner-facing "resolve unbound run" control (Desirable, needs approval). A hand-written transaction that edits a scope row and then inserts one can deadlock with a guarded commit; PostgreSQL detects it and rolls one side back (the automation treats it as retryable).

**Step 6 plan: APPROVED (user, 2026-12-22) with refinements.** One-time hold for the first genuine insertion (the approved preview must match the exact report and plan later confirmed); daily health check at 21:00 UK; Monday weekly heartbeat; no fixed supervision period (acceptance is evidence-based, not time-based); daily success messages stay on during initial production supervision until the owner approves switching them off; missed-run, holiday and notification de-duplication behaviour tested. Persistent scheduling needs separate approval. No production changes. Desirable items deferred.

**Step 6: scheduling and supervision (implementation and operational tests ACCEPTED on DEV, 2026-12-22; timers installed but DISABLED).**
- *Schedule (systemd user units, `tools/ibkr-automation/systemd/`).* Attempts at 13:00, 16:00 and 20:00 Europe/London; health check at 21:00 Europe/London; `Persistent=true` (a time missed while the machine was off runs once on return). The attempt unit treats exit codes 3 (paused), 4 (stopped) and 5 (lock held) as normal; a crash (1) or refusal (2) starts the crash notifier (`OnFailure`). `install.sh` installs and verifies the units and never enables a timer. Running while logged out needs `loginctl enable-linger` (root, once).
- *Retries and the final attempt.* Retries are the three daily attempts (plus the fetcher's own in-attempt retries of IBKR's temporary codes). `--scheduled` makes an attempt from 19:30 UK the final attempt: retryable failures are notified only then; a catch-up after midnight belongs to the new day.
- *Concurrency.* Unchanged kernel lock; the health check and crash notifier wait for it (shared state folder). Crash exit code changed from 4 to 1 so that a crash is no longer counted as a normal "stopped".
- *One-time hold (`"holdNewRows": true`).* An attempt that would insert new rows imports nothing: it records the v2 and control report SHA-256, the plan fingerprint, counts by type and the reconciliation date (job state and one failed run `insertion_hold`) and sends "action needed". Later attempts stop in preflight (`insertion_hold_pending`; no retrieval, no database record; status banner and one message per day). Release: `run.ts --auto --release-hold <v2 SHA-256> --plan <plan fingerprint>`, matched exactly against the hold, re-uses the held stored reports with their original times (no retrieval) and confirms only if the freshly computed plan fingerprint equals the approved one (`hold_plan_changed` otherwise; nothing imported). The fingerprint is the one the Import page preview shows for the same report (unit-tested). `--clear-hold` discards a hold.
- *Health check (`health.ts`, daily 21:00).* Read-only towards the database. Token expiry from `IBKR_FLEX_TOKEN_EXPIRES` (only that line is read): one warning in the 30-day band (also if the 30th day itself was missed), daily from 7 days and after expiry. Overdue: the import page's rule (`reconciliationOverdue`, three business days, UK and US holidays excluded), auto mode only, once a day. Mondays (UK): `weekly_health_ok` or `weekly_health_attention` with the last reconciliation date; healthy only when nothing is open (auto mode, reconciled, not overdue, not paused, no held import, nothing awaiting reconciliation, no pending hold, token date recorded and over 30 days away, no crash in seven days).
- *Rules.* Pure and unit-tested in `src/lib/ingest/automationSchedule.ts` (broker-neutral): final attempt, once-per-event-per-UK-day de-duplication with a week of history, token status, weekly verdict, hold blocking and release matching; `run.ts` uses them for its notifications.
- *Evidence (2026-12-22).* 1,586 tests passed (full suite excluding integration; 23 new: 17 schedule-rule tests including Christmas/New Year, Easter 2027 (UK-only Easter Monday) and US-only holidays and both 2027 clock changes, 6 hold tests on the fake database including preview-fingerprint equality and a plan changed by a manual import); type check and lint clean; scratch build OK; notifier tests 58 of 58. 10 deliberate mutations of the new safeguards all caught. DEV database checks: automation 25 of 25 (2 new: hold and refused release on the real database), runs 27 of 27, IBKR 35 of 35. Operational tests through systemd: calendar (13:00 UK = 13:00 UTC in winter, 12:00 UTC in summer; correct across 28-03-2027 and 31-10-2027); a refused attempt (auto mode off) triggered the crash notifier, which sent one real "job stopped unexpectedly" message and on a second failure the same day sent none; a held lock gave exit 5, treated as normal, no crash message; a timer with the same settings stopped across two scheduled times ran exactly once on restart; health dry runs for each token threshold, an overdue date and a bank-holiday Monday; one real weekly message ("needs attention": token expiry date not recorded), not repeated the same day; the daily health service ran through systemd; the real attempt unit (auto mode enabled temporarily with the hold on, configuration then restored byte for byte) skipped correctly. Database fingerprints identical before and after all tests (1,856 transactions unchanged). The two test crash records were removed from the health state afterwards so that they do not affect the next weekly message. All test units removed; the timers are installed but disabled.
- *Acceptance (user, 2026-12-22).* Implementation and operational test results accepted; commit and push approved; the schedule stays disabled for now. Production untouched.
- *Remaining operational acceptance items (Essential; each needs its own approval where marked).*
  1. Owner records `IBKR_FLEX_TOKEN_EXPIRES=YYYY-MM-DD` (the Flex token's expiry date shown in the IBKR portal) in the owner-only `ibkr-flex-queries.env`; verified by a health-check dry run (token status known, no "expiry date not recorded").
  2. Owner enables linger (`loginctl enable-linger jonathan`, as root) so the jobs run while nobody is logged in; verified with `loginctl show-user jonathan -p Linger`.
  3. *Approval:* DEV schedule enabled, with `"autoConfirm": true`, `"holdNewRows": true` and `"dailySuccess": true` in the automation configuration.
  4. Scheduled runs observed with the expected outcomes (skips, nothing new, retries, health check, Monday heartbeat), from the logs and messages; evidence-based, no fixed number of days.
  5. *Approval:* the supervised first genuine insertion: the hold triggered by real new transactions, the preview reviewed (SHA-256 and plan fingerprint matched), the release run, rows read back, binding reconciliation OK; `"holdNewRows"` then removed.
  6. Step 7 acceptance and documentation, then production per the checklist below (separate approval for every production action).
- *Production readiness checklist (document only; every production action needs its own explicit approval).*
  1. Evidence on DEV: the supervised first genuine insertion (through the one-time hold and release) completed, read back and bound OK; the schedule then ran unattended on DEV with the expected outcomes (no fixed number of days).
  2. Production backup taken and restore-verified before any change.
  3. **All six** ingestion migrations applied to production in order, each verified (function signatures, grants, guard checks without owner data) before the next: `20261217090000_broker_ingestion_foundation`, `20261218090000_ingest_commit_run_binding`, `20261219090000_ingest_commit_broker_id_recheck`, `20261220090000_ingest_commit_adoption_full_row_check`, `20261221090000_automation_decisions`, `20261222090000_automation_commit_guard`. (Corrected 2026-12-22: this item first named only the last two; the native importer and the CSV import route need all six.)
  4. Code: the Step 4, 5 and 6 commits deployed to production; build and smoke check of the Import page (manual import unchanged).
  5. Production configuration and credentials on the production host only (owner-only files): automation config (owner, the two IBKR portfolios, state folder, `"autoConfirm": true`, `"holdNewRows": true` for the first production insertion, `"dailySuccess": true`), Flex token and query ids with `IBKR_FLEX_TOKEN_EXPIRES`, Pushover keys, report store path. Never copied from DEV files by a script; nothing printed.
  6. First production run in observe mode (database fingerprint unchanged), then one supervised automatic attempt.
  7. **Only one environment runs the schedule**: DEV timers disabled (`systemctl --user disable --now holdingshub-ibkr-auto.timer holdingshub-ibkr-health.timer`) before production timers are enabled; both import into different databases but would retrieve and notify for the same IBKR account.
  8. Production timers enabled (user units with linger, or the host's equivalent), first scheduled runs watched.
  9. Daily success messages stay on until the owner approves switching them off; `"holdNewRows"` removed after the first production insertion has been released and verified.
  10. Rollback: disable the timers (automation stops; manual import unaffected); the database changes are additive.

**Production deployment plan: ACCEPTED (user, 2026-12-22) with decisions.** Planning only; every production step still needs its own explicit approval.
- *Separation kept.* DEV keeps no access to production. The owner runs every production command, guided step by step (scripts and expected results prepared on DEV).
- *Rehearsal (Essential).* The whole sequence (six migrations, code, data preparation, adoption dry runs, catch-up import preview, reconciliation, and old code against the new schema) is rehearsed first on an isolated copy of a production backup, restored into a separate scratch database on DEV (never DEV's own database).
- *Facts first.* Production's actual transaction history (including IBKR rows after 25-09-2026 imported by the Power Query, which must be adopted, never re-inserted) and its migration history are established from read-only checks before anything is prepared.
- *Production-mode change (approved, not started).* The automation tools gain an explicit production mode: the configuration names the environment file and the exact expected database host; anything else is refused. The DEV safeguards (local DEV stack only) stay as they are.
- *All six migrations* are required (production readiness checklist item 3, corrected above).
- *Rollback never silently discards transactions.* The change window is kept closed to other writes (app and price streamer stopped from the backup until verification). Before any restore, the live database is compared with the backup and every transaction, transfer, import run and decision created or changed since the backup is exported and listed; a restore proceeds only with the owner's explicit decision on that list, and the listed rows are re-applied or re-imported afterwards.
- *Single scheduler.* Before production scheduling is activated, the DEV timers are disabled, `autoConfirm` is removed from the DEV configuration, and it is verified that no DEV attempt or health check is still running (job lock free, no active unit).
- *Environment label (promoted from Desirable).* Automation notifications carry a simple DEV or PROD identifier.
- *Open DEV prerequisite.* The supervised first genuine insertion on DEV (hold, review, release) remains before Step 7 acceptance and production. **Done 23-12-2026; see Step 7 below.**

**Reconciliation standard revised (owner, 2026-12-23).** In development and testing on DEV; not committed; automation stays paused until the owner accepts the results.
- *Trigger.* The 23-12-2026 13:00 attempt (D = 22-12) paused on `reconciliation_mismatch`, with nothing imported. The ISA Part 1 differences were USD +0.00000001 and GBP −0.000000005, and the TRD FX Balances quantity discrepancy changed by 0.00000025 (0.000006021 to 0.000006271). All of these are IBKR's own published precision (conversion legs to 8 decimals, Forex P/L and FX Balances quantities to 6, Cash Report to 9), not missing or wrong transactions.
- *Investigation result (recorded, not used by the rule).* IBKR rounds its 6-decimal quantities half away from zero. This explained 210 of 210 paired lines, against 198 for truncation and 209 for half-even. The changes in the TRD FX quantity discrepancy equal exactly the rounding of each new USD movement to 6 decimals. Its level has carried a constant 0.000002 since at least 25-09-2026, unexplained and immaterial.
- *Revised standard (owner).*
  - Cash balances match to the nearest penny or cent in their own currency.
  - Broker-side FX reconciliation matches to the nearest penny in base currency.
  - Share quantities and individual transaction details remain exact.
  - Actual booked broker amounts are used.
  - Full unrounded differences are recorded.
  - Balances are reconciled cumulatively, with no daily rebasing.
  - All duplicate-prevention, approved-item, import and recovery safeguards are kept.
  - Automation does not pause solely because of immaterial sub-penny broker rounding.
- *Implementation* (`adapters/ibkrReconcile.ts`; IBKR-specific; no accounting, import or database change). "Matches to the penny or cent" means the difference, rounded to 2 decimals, is zero (under half a penny or cent: 0.004999999 passes, 0.005 pauses).
  - **Part 1:** both checks (from the fixed anchor and from the control's own starting cash) use this test. Both differences are recorded unrounded. The anchor is never moved forward, so sub-penny differences accumulate and pause once they reach half a penny or cent.
  - **Part 3:**
    - The difference less the FX quantity effect (discrepancy × close) must be under half a penny, and so must each of IBKR's identities. IBKR's stated rounding is recorded.
    - An FX quantity discrepancy whose base effect is under half a penny is recorded and does not need approval.
    - One of half a penny or more still needs an approved item at its exact value, and any change pauses.
  - **Parts 2 and 4 and holdings:** unchanged (penny rule; every new itemised item pauses until approved; holdings exact).
  - **Conversion legs:** unchanged. The v2 Trades section carries no booked foreign amount, so the existing rule stays (foreign leg = −Quantity × TradePrice to 8 decimals; GBP leg = booked Quantity).

**Permanent project requirement: proportionate financial validation (owner, 2026-12-23).** HoldingsHub is a personal portfolio tracker, not a forensic accounting platform. This applies to IBKR, Trading 212 and every future integration:
- **Cash balances:** match to the nearest penny or cent in their own currency.
- **Broker-side FX and revaluation:** match to the nearest penny in base currency.
- **Exact:** share quantities, individual transaction details and duplicate prevention.
- **Recorded, never a reason to pause:** full unrounded differences are kept for diagnosis. Sub-penny broker rounding is never a reason to pause, and a broker's internal rounding conventions are not reverse-engineered unless a material difference requires it.
- **Material differences still pause:** a difference of half a penny or cent or more stops or pauses as before. Balances are reconciled cumulatively, never rebased daily, so small differences cannot be hidden. Approved-item, import and recovery safeguards are kept.

**Step 7: DEV operational acceptance (ACCEPTED by the owner, 2026-12-23).** IBKR automation is accepted on DEV. Production is untouched.
- *Operational acceptance items (Step 6).*
  1. Token expiry recorded (2027-11-15), on 22-12.
  2. Linger enabled, on 22-12.
  3. DEV schedule enabled, at 19:28 UK on 22-12.
  4. Scheduled runs observed: skips, health check, and a genuine reconciliation pause on 23-12 that was correctly handled.
  5. Supervised first genuine insertion, below.
- *Pause and resolution.* The 13:00 attempt on 23-12 paused on IBKR sub-penny precision, with nothing imported. The reconciliation standard was revised by the owner (commit 87f55ca). The owner then resumed in the app (decision 944eef88, 13:40 UK).
- *First genuine automatic insertion (owner-approved).*
  - **Held:** attempt bb4cc03b passed all 11 checks and was held with 3 new rows (v2 `2e6572fb1fd2…`, control `11889e662ae6…`, plan `1292290a5a0f…`). The owner reviewed the rows against the IBKR source lines.
  - **Released:** the release (attempt 12e99cb3) committed run 7b8fc256 (3 inserted, 0 adopted). The binding reconciliation is OK as at 22-12 and equal to the projection. No in-flight record or hold remains.
  - **Rows:**
    - TRD BUY 1 SNDK: 86 USD + 0.34916025 USD commission = £67.48618619;
    - ISA META dividend 9.98 USD: £7.799869;
    - ISA META withholding −1.50 USD: −£1.172325.
  - **Verified:**
    - transactions 1,856 → 1,859, with the original 1,856 unchanged (same checksum);
    - SNDK 14 = IBKR, and all holdings equal (3/3, 16/16);
    - the two FXM rows for 22-12 are still deferred (not final);
    - a further attempt (0e4d0739) skipped, with no run and no rows;
    - evidence in the DEV evidence store, `migrations/step6-automation/first-insertion-2026-12-23/`.
- *Configuration after acceptance (owner-approved).* `holdNewRows` removed: valid new transactions now import automatically. `autoConfirm` and `dailySuccess` stay on during supervision. The previous configuration is saved in the evidence store.
- *Next.* Production deployment per the accepted plan above (every production action separately approved).


**Production preparation (approved work package A+B+C, 23-12-2026; DEV only, production untouched).** Deployment kit: `deploy/broker-ingestion/README.md`.
- *A. Read-only production check* (`prod-check.sql`).
  - One pure-ASCII SELECT for the dashboard SQL editor. It works before and after the migrations.
  - It reports the migration history, ingestion objects and per-portfolio checksums. The content checksum leaves out ids, created_at and source_key and names assets by ticker, because production's IBKR ids differ from DEV's.
  - It also lists rows created since 26-09-2026, IBKR rows after 25-09, the pre-C15 zero shape, the `mirror_settle_to_cash` check, assets and function checksums.
  - It prints no secrets, notes or full account numbers.
  - Expected values come from DEV's 16-12 backup (DEV and production were aligned on 25-09, and DEV had no new transactions until 16-12).
- *B. Production mode* (`tools/ibkr-automation/environment.ts`; README "Production mode").
  - `"environment": "PROD"` needs an absolute owner-only `envFile` and the exact `expectedDbHost`.
  - Refused: a URL that is not https, any other or similar-looking host, a DEV host, a missing key or report store, production settings in a DEV configuration, and `.env.local` as a production env file.
  - DEV behaviour is unchanged.
  - `HOLDINGSHUB_CONFIG_DIR` (absolute) selects the settings folder for the tools and both credential scripts.
  - Notifications are titled "HoldingsHub DEV" or "HoldingsHub PROD".
  - `install.sh --prod` adds drop-ins (settings folder, "(PROD)" labels), is refused on the DEV host, and never enables timers; a DEV install is refused on the production host.
  - Tests: 8 unit tests (7 of 7 mutations caught), 12 notifier and fetcher tests (66 of 66 and 95 of 95 pass), and refusal checks of the real tools.
- *C. Migrations, rehearsal and rollback.*
  - Six atomic apply scripts carry the Supabase CLI's own statement split (taken from a real `supabase migration up`; checked against the committed files) as base64 with an md5. Each checks its order, records the CLI-format history row and verifies its objects and EXECUTE grants.
  - A separate rehearsal Supabase stack on DEV (ports 554xx) restores a production backup without touching DEV's database. It turns off automatic grants so the backup's own grants are reproduced exactly.
  - `rollback/changes-since.sql` lists everything created since a backup, plus per-portfolio/year checksums that reveal edits and deletions, before any restore.
  - Rollback order: stop automation; code only; targeted repair; restore only after the export and the owner's decision.
  - Stand-in test (DEV backup of 16-12): the restore had no unexpected errors. CLI-applied and script-applied schemas are identical to DEV's. Transactions were byte-identical before and after. Every misuse was refused with nothing changed (out of order, repeated, damaged, mid-way failure). Old-style insert, edit and delete work under the new schema.
- *Owner actions needed next.*
  1. Run `prod-check.sql` and the host facts (Phase 0).
  2. Take a production backup (Phase 1) and copy it to DEV for the real rehearsal (Phase 2).

  Production data-preparation scripts are written only from those facts.

**Production rehearsal (approved, 23-12-2026; production and DEV's own database untouched).**
- *Evidence collected by the owner.*
  - Read-only check and backup, through psql and pg_dump on CT 225 (PostgreSQL client 17, matching the server's 17.4).
  - The database password was reset and is kept in 1Password; nothing depended on it.
- *Facts.*
  - Production had 1,875 transactions. The 1,792 aligned on 25-09 are unchanged, apart from the deliberate HCMC note.
  - 28 IBKR ISA rows came from the Power Query (28-09 to 04-11), and 55 Trading 212 ISA rows exist on production only.
  - Migration history: 13 rows, as expected.
  - After the pre-C15 correction, production's IBKR rows are content-identical to DEV's. The catch-up is 39 rows (05-11 to 22-12).
- *Format constraint found.* The native import accepts only Export v2 reports. DEV's historical adoption used the original-format archives, so production cannot repeat it.
  - The rolling v2 report (25-12-2025 to 22-12-2026) adopts every row in its period and inserts the catch-up rows.
  - Automation never adopts, so the catch-up is one manual Import page confirm: observe retrieves the report, then the owner previews and confirms it.
  - IBKR rows before 23-12-2025 stay without source keys on production (220 ISA, 125 TRD). This is duplicate-safe: a later report adopts matching rows and sends anything else to review, never inserting it.
- *Production data scripts* (generated from the backup by `deploy/broker-ingestion/prod-data/gen_prod_data.py` into the protected evidence store, not Git; delivered to CT 225 through PVE-Home):
  - the pre-C15 correction and its reverse;
  - the IBKR portfolio setup (`broker_account_ref` from the account number in the portfolio name, baseline 25-09-2026).

  Each is atomic and pure ASCII. It requires production's IBKR data to be exactly as rehearsed, and proves that nothing else changes.
- *Result.* `rehearsal/end-to-end.sh` passed every check on a fresh restore (the full list is in the kit README).
- *New production settings.*
  - `HOLDINGSHUB_REPORT_STORE` in the app's env file (needed by the broker import page).
  - The automation configuration and credentials under `~/.config/holdingshub-prod`.
- *Runbook.* `deploy/broker-ingestion/RUNBOOK.md`.
- *Decisions for the owner.*
  1. Approve the pre-C15 correction on production (Essential).
  2. Approve the deployment and its window.

  Recorded separately (not in scope): keys for IBKR rows before 23-12-2025 (Desirable); the DEV-only HITI/XOS split corrections; production's four functions stored with Windows line endings (cosmetic).

**Owner approvals (23-12-2026).**
- *Rehearsal results accepted; the production deployment kit is considered ready.*
- *Pre-C15 correction APPROVED for production*, as part of the deployment, using exactly the rehearsed guarded scripts (sha256 `1e05d485…` for the correction, `3265d7c0…` for the setup).
  - It changes 142 IBKR rows from 0 to blank: 134 FX rates (`cash_fx_to_portfolio`: 88 ISA FXM, 45 TRD FXM, 1 TRD SPL) and 8 ISA security-transfer cash values (`cash_value`).
  - On the production copy, the app's accounting snapshot was byte-identical before and after, for all 7 portfolios.
  - This is the recorded, one-off exception to transaction immutability (ACCOUNTING.md §15 item 3), as on DEV on 17-12-2026.
- *The deployment window is NOT yet approved.* Nothing on production starts until the owner approves it.

**Deployment grouped into six self-checking blocks (`deploy/broker-ingestion/RUNBOOK.md`; 23-12-2026)**, to minimise the owner's manual steps.
- *Database step.* Block 2 applies the six migrations, the correction and the IBKR setup in ONE transaction (`psql --single-transaction`, `ON_ERROR_STOP`).
  - A refusal by any script changes nothing, and the block restarts the app on its old code.
  - Before applying, it takes and verifies a backup and confirms that production's IBKR data and schema are exactly as rehearsed.
- *Credentials.* The automation credentials are DEV's three proven settings files, copied by the owner through PVE-Home. This includes `ibkr-flex-queries.env` (v2 and control query ids, token expiry), which the credential scripts do not create.
- *Tested.* The blocks were run exactly as written, against a fresh restore of the production backup inside the rehearsal database container, with stand-ins for sudo, git, npm, curl and systemd:
  - Block 1 passed, including correcting file permissions.
  - Block 2 reached the byte-identical rehearsed state, and a second run was refused with nothing changed.
  - A failure injected into the last of the eight scripts rolled everything back, migrations and correction included, and restarted the app; a genuine run afterwards reached the rehearsed state.
  - Block 3 passed: the build gets the production env without the database password, the report-store line is never duplicated, and a re-run or an unexpected commit is handled.
  - Blocks 5 and 6 passed.

**PRODUCTION DEPLOYMENT COMPLETED (26-12-2026; accepted by the owner the same day).** The owner ran every production command; DEV had no production access.
- *Before the window.*
  - DEV automation since 23-12 was clean: binding reconciliations OK, no holds or pauses, health checks OK.
  - Five new IBKR rows had arrived: the two 22-12 FX rows that the rehearsal deferred, plus a dividend, its withholding tax and an FX row dated 23-12. None of this invalidated the rehearsal.
  - The data scripts and DEV's three automation settings files were copied through PVE-Home (`pct pull`/`pct push`); all 8 files were verified identical.
- *Adjustments on the day.* Neither changed the code, the database scripts or any safeguard.
  - Production was running `22e8269` (the price-streamer watchlist fix), not `bca5119`. `22e8269` is an ancestor of the deployment commit `5a68e13`, and its streamer code is byte-identical there; its app code is identical to the rehearsed `bca5119`. So the rollback evidence applies unchanged, with `22e8269` as the rollback target.
  - Seven untracked owner scripts (`*.mjs`) in `/opt/holdingshub` were left untouched. None collides with a tracked path.
  - Passing the database password through `PGPASSWORD` failed, so psql and pg_dump prompted for it at each connection instead.
- *Block 1 (prepare):* OK. Kit at `5a68e13` verified, and production's IBKR data and schema exactly as rehearsed. Automation settings written in `~/.config/holdingshub-prod`.
- *Block 2 (window start 13:59:30 UTC):* OK.
  - Backup `prod-20261226T135930Z.dump` was verified (sha256 `629b6191…`).
  - The six migrations, the pre-C15 correction and the IBKR portfolio setup were applied in one transaction, and every result line matched the rehearsal.
  - The correction summary was `144 | 0 | 1875`: 134 FX-rate fields plus 8 transfer cash values (142 rows), and 10 rows that were already blank.
- *Block 3:* OK. Commit `5a68e13`, new build, report-store setting added, both services active, health 200. The owner checked the overview.
- *Block 4 (catch-up):*
  - SNDK was created (USD). The preview showed 44 new and 135 linked (historical matches), with 0 review and 0 deferred.
  - The 141 to 135 difference is IBKR's rolling 365-day window, now 26-12-2025 to 25-12-2026. It no longer includes the 6 rows dated 23-12-2025, which stay as they are (unkeyed, duplicate-safe).
  - The Import page first showed "Pre-import checks failed". That was the stored result of the retrieval made before SNDK existed, not of the plan on screen. A fresh observe then passed (projected reconciliation OK as at 25-12-2026), and the owner confirmed: Done.
- *Block 5:* OK.
  - Observe passed all 11 gates: already imported 179, new 0, deferred 0, projected reconciliation OK as at 25-12-2026, sub-penny residuals unchanged from DEV.
  - The first production automatic attempt recorded `nothing_new` with a binding reconciliation equal to the projection.
  - The post-deployment check was saved on production.
- *Scheduler handover:*
  - DEV: both timers disabled and stopped, `autoConfirm` removed from DEV's configuration (backup kept), and DEV auto mode now refuses. No job was running and the lock was free.
  - Block 6 (production): settings verified (PROD, autoConfirm, first-insertion hold, daily success messages); the units point at the production settings; linger enabled; timers at 13:00, 16:00 and 20:00 UK plus the 21:00 health check. **Production IBKR automation is live; DEV no longer schedules.**

**Follow-up items (recorded 26-12-2026; each needs the owner's approval where it changes anything).**
1. *First genuine automatic production insertion:* verify the held first insertion, release it, then remove the one-time `holdNewRows` hold (owner approval).
2. *Evidence transfer:* copy the remaining production backup (`prod-20261226T135930Z.dump`) and the deployment logs and checks from `~/prod-checks` to DEV's protected evidence store when the owner returns.
3. *Notifications:* review the production automation notifications (daily success messages stay on until the owner decides).
4. *Currency selector (new-asset confirmation):* simplify it to list GBP, USD and EUR first, keeping other currencies available if needed. Desirable.
5. *Stale pre-import status on the Import page:* make clear that "Pre-import checks" is the last retrieval's result (with its time), not the plan on screen, so a result recorded before new assets were created is not mistaken for a failure. Desirable.
6. *Trading 212 integration:* the next major development priority, reusing the IBKR ingestion infrastructure (report store, import route, preview and confirm, automation, reconciliation, notifications) wherever possible, with Trading 212 rules isolated in its own adapter.
- Also due now that deployment is done, previously deferred by the owner: the review of the DEV Supabase CLI access token, which gives management access to production.
