// ============================================================
// IBKR Source Lines — NEW BASE QUERY, proposed, NOT YET added to the
// real workbook.
//
// WHY THIS QUERY EXISTS: the real Excel runtime's Formula Firewall
// rejected the v1 cross-query design with:
//   "Formula.Firewall: Query 'IBKR Combined Transactions' (step
//   'Result') references other queries or steps, so it may not
//   directly access a data source. Please rebuild this data
//   combination."
// This is Power Query's standard, well-documented rule: a single query
// step may not BOTH call a native data-access function (File.Contents,
// here) AND reference another query, in the same query. v1 broke this
// because "IBKR Combined Transactions" called File.Contents(SourcePath)
// directly (via its own DetectBlocks) while ALSO referencing
// "IBKR FXM Daily" (itself, transitively, backed by the same file via
// "IBKR Forex PL Staging"). The fix is exactly what was proposed for
// review: isolate ALL native file access into one dedicated base query
// that nothing else mixes with a query reference.
//
// THIS is now the ONLY query in the whole workbook that calls
// File.Contents. Every other IBKR query (Forex PL Staging, Combined
// Transactions) must reference THIS query for the raw lines instead of
// touching the file themselves — never both.
//
// Output: a plain list of raw text lines (unparsed — no CSV-splitting
// done here), exactly what `Lines.FromBinary(File.Contents(path), ...)`
// already produced inline in both v1 queries. Kept deliberately minimal
// (no ParseLine/DetectBlocks logic moved here) to keep this change as
// small and low-risk as possible relative to the validated v3 checkpoint
// — see the design note in IBKR_Combined_Transactions_WITH_FXM_V2.m for
// why a larger "do the CSV-line-splitting here too" version was
// considered and deferred.
//
// IBKR-specific only, scoped like every other IBKR_*.m file.
// ============================================================
let
    // ---- Configuration: the designated single-file IBKR Importer Source
    //      folder. Exactly one genuine .csv must be present here at
    //      refresh time. Excel lock/temp files (~$...) are ignored, not
    //      counted. Never auto-selects "newest" — zero or multiple
    //      genuine CSVs both fail loudly instead. ----
    SourceFolder = "<IBKR_IMPORTER_SOURCE_FOLDER>",

    FolderFiles = Folder.Files(SourceFolder),

    CsvFiles = Table.SelectRows(
        FolderFiles,
        each Text.Lower([Extension]) = ".csv" and not Text.StartsWith([Name], "~$")
    ),

    CsvCount = Table.RowCount(CsvFiles),

    Result =
        if CsvCount = 0 then
            error Error.Record(
                "IBKR.NoSourceFileFound",
                "No .csv file found in the designated IBKR Importer Source folder (" & SourceFolder & "). " &
                "Place exactly one combined IBKR Flex export .csv file in this folder before refreshing."
            )
        else if CsvCount > 1 then
            error Error.Record(
                "IBKR.MultipleSourceFilesFound",
                Text.From(CsvCount) & " .csv files found in the designated IBKR Importer Source folder (" & SourceFolder &
                "), expected exactly 1: " & Text.Combine(CsvFiles[Name], ", ") &
                ". Remove all but the one current combined IBKR Flex export before refreshing."
            )
        else
            Lines.FromBinary(CsvFiles{0}[Content], null, null, 65001)
in
    Result
