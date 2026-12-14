# Broker importer Power Query definitions (preserved 2026-12-14)

These are the Power Query (M) definitions from the three Excel workbooks that currently turn broker reports into HoldingsHub's 10-column import CSV:

`portfolio, ticker, transaction_type, date_time, quantity, price, fee, fxrate, cash_value, notes`

They are kept here as a permanent, versioned record of the current import logic. **The Excel workbooks remain the operational tools**, and nothing here is run by HoldingsHub.

## Sanitisation
Six values were replaced with placeholders (11 occurrences in total). The real values, and the unmodified definitions, are kept only in the protected DEV evidence store (`~/holdingshub-evidence/`, outside Git; see `extracted/PLACEHOLDERS-2026-12-14.json`).

| Placeholder | Meaning |
|---|---|
| `<IBKR_ISA_ACCOUNT_ALIAS>`, `<IBKR_TRD_ACCOUNT_ALIAS>` | IBKR Flex `AccountAlias` values that map to `IBKR ISA STK` / `IBKR TRD STK` |
| `<IBKR_IMPORTER_SOURCE_FOLDER>` | IBKR source folder |
| `<T212_ISA_SOURCE_FOLDER>`, `<T212_TRD_SOURCE_FOLDER>` | Trading 212 source folders |
| `<ETORO_IMPORTER_SOURCE_FOLDER>` | eToro source folder |

Apart from these placeholders, each `.m` file is exactly the query text shown by Excel's Advanced Editor. Line endings are normalised to LF.

## Workbooks and architecture
In each workbook exactly one query reads files; every other query only references other queries (Excel's Formula Firewall rule).

| Workbook (SHA256 prefix) | Queries | Main logic | New-row detection |
|---|---|---|---|
| IBKR Importer v5 (`87d2c41b535b`) | Source Lines → Forex PL Staging → FXM Daily → Combined Transactions (v5c) | Flex sections Trades, Cash Transactions, Transfers, Corporate Actions (→ SPL), Forex P/L Details (→ daily FXM); NetCash is authoritative for cash; unknown sections or types stop the refresh | **None**: selected by hand |
| T212 Importer (`9c4d5f72673b`, BUILD v4) | Source Rows, Settings, Instrument Map → Engine → All / Import / Review / Checks | ISA and TRD in one engine; account from folder; dedupe by T212 ID (content key for dividends); clean-ratio splits, otherwise Review | `LastImportedUTC` per account (set by hand) |
| eToro Importer (`b8554e5a44f5`, BUILD v1) | same shape as T212 | Account Activity feed; statement control totals and holdings-snapshot reconciliation on Checks; adjustments and copy-trades always go to Review | `LastImportedUTC` (set by hand) |

The importers were built in this order, and each improved on the last. This is why the three manual procedures differ.

## Current manual procedures
**IBKR**
1. Run the year-to-date combined Flex report (both accounts, the sections above).
2. Put exactly one `.csv` in the IBKR source folder. The refresh stops on 0 or more than 1.
3. Data > Refresh All.
4. Save the *IBKR Combined Transactions* sheet as CSV UTF-8.
5. **Remove by hand the rows already imported.**
6. Import into HoldingsHub (preview, then confirm).

*Forex PL Staging* is an audit view only.

**Trading 212** and **eToro** (from each workbook's README sheet)
1. Put the export(s) in the active folder: T212 History CSVs in the ISA/TRD folders; for eToro, the YTD account statement `.xlsx`.
2. Data > Refresh All.
3. Checks first row must say READY.
4. Review must be empty (or resolved).
5. Save the *Import* sheet as CSV UTF-8 and import it.
6. After a successful import and reconciliation, set Settings > `LastImportedUTC` to the Checks "Suggested next cutoff".

There is no 1 January reset. Overlapping exports are de-duplicated.

## Re-extracting a workbook
The extractor is `tools/pq-extract/pq_extract.py` (Python standard library only). It reads the Power Query package directly from an `.xlsx`.
1. Copy the workbook into `~/holdingshub-evidence/intake/`.
2. `python3 -I tools/pq-extract/pq_extract.py ingest <intake file>`: checksum log plus a read-only original.
3. `python3 -I tools/pq-extract/pq_extract.py extract <originals file>`: writes a new `extracted/<sha12>/` folder with the queries, tables, dependencies, an inventory, warnings and a redaction review.
4. **Mandatory fidelity check:** paste one representative query from Excel's Advanced Editor into a `.txt` file, then run `python3 -I tools/pq-extract/pq_extract.py compare <extracted dir> "<query name>" <pasted.txt>`.

Self-test, using synthetic data only: `PQX_TEST_DIR=<empty scratch dir> python3 -I -B tools/pq-extract/tests/run_tests.py`.

## Verification record (2026-12-14)
- All three workbook SHA256 checksums were confirmed against the Windows originals.
- Query lists matched Excel's Queries & Connections pane: IBKR 4, T212 8, eToro 8.
- Advanced Editor fidelity:
  - *IBKR Combined Transactions*: exact byte match.
  - *T212 Engine* and *eToro Engine*: match apart from line endings.
- Not extracted: nothing. The workbooks contain no data model, macros or external links.
- Known cosmetic items, left unchanged in the workbooks:
  - a duplicate connection, `Query - IBKR FXM Daily1`
  - a stale header comment in *IBKR Source Lines*
  - the extractor's false "unresolved name `fields`" warning

The future native ingestion requirements and scope rules are in `CLAUDE.md` ("Broker Ingestion Initiative").
