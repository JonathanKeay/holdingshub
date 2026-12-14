// ============================================================
// T212 Source Rows          BUILD v4 2026-09-24 (per-file combine, header check)
// The ONLY query in this workbook that reads files. Every other query
// references queries only (Excel's Formula Firewall rule learned on the
// IBKR workbook: one query must not both read a data source and
// reference another query).
//
// The account is decided solely by WHICH FOLDER a file is in - never
// guessed from the file's contents. Edit the two folder paths below if
// your folders live elsewhere.
//
// These are ROLLING ACTIVE folders ("T212 Importer Source"). Every *.csv
// directly inside each folder is read (sub-folders and Excel lock files
// "~$..." are ignored). They may hold one cumulative export, several
// overlapping or incremental exports, or files from two calendar years
// around year-end - overlaps are de-duplicated later. Archived files in
// "T212 Historical Exports" are never read.
//
// Output: one row per CSV data row, all values still as raw text, with
// the time column normalised to "TimeRaw". A file with no data rows
// (e.g. an empty "no activity" export) still appears once, with a null
// Line, so it is listed in T212 Checks.
// ============================================================
let
    AccountFolders = #table(
        type table [Account = text, Portfolio = text, FolderPath = text],
        {
            {"ISA", "T212 ISA STK", "<T212_ISA_SOURCE_FOLDER>"},
            {"TRD", "T212 TRD STK", "<T212_TRD_SOURCE_FOLDER>"}
        }
    ),

    // Older exports call the time column "Time"; newer ones "Time (UTC)".
    // Both are UTC (verified against overlapping exports).
    TimeColumns = {"Time (UTC)", "Time"},

    // Every column seen in any T212 History export so far, plus the
    // matching currency columns. Missing optional columns are added as
    // blanks; unknown extra columns are reported in T212 Checks.
    DataColumns = {
        "Action", "ISIN", "Ticker", "Name", "Notes", "ID",
        "No. of shares", "Price / share", "Currency (Price / share)", "Exchange rate",
        "Result", "Currency (Result)", "Total", "Currency (Total)",
        "Withholding tax", "Currency (Withholding tax)",
        "Currency conversion fee", "Currency (Currency conversion fee)",
        "Transaction fee", "Currency (Transaction fee)",
        "Finra fee", "Currency (Finra fee)",
        "Stamp duty reserve tax", "Currency (Stamp duty reserve tax)",
        "Stamp duty", "Currency (Stamp duty)",
        "French transaction tax", "Currency (French transaction tax)"
    },
    KnownColumns = TimeColumns & DataColumns,
    RequiredColumns = {"Action", "Total"},
    OutputColumns = {"Line", "TimeRaw", "TimeColumn", "UnknownColumns"} & DataColumns,
    // File metadata is added INSIDE ParseFile, after the CSV has been cut
    // down to OutputColumns - there is no outer file table merged with
    // CSV rows, so the folder's file-name column can never meet the CSV's
    // own "Name" (instrument name) column.
    FileColumns = {"File", "Account", "Portfolio"},
    FinalColumns = FileColumns & OutputColumns,

    ParseFile = (content as binary, fileName as text, account as text, portfolio as text) as table =>
        let
            // Quote-aware CSV parsing: a quoted field may contain commas.
            IsEmpty = Binary.Length(content) = 0,
            Raw = Csv.Document(content, [Delimiter = ",", Encoding = 65001, QuoteStyle = QuoteStyle.Csv]),
            // The header row is checked BEFORE it becomes column names: a
            // repeated header (e.g. two "Name" columns) stops the refresh
            // with the file named, instead of a generic duplicate-field error.
            HeaderRow = List.Transform(Record.ToList(Raw{0}), each Text.From(_ ?? "")),
            RepeatedHeaders = List.Select(List.Distinct(HeaderRow), (h) => List.Count(List.Select(HeaderRow, each _ = h)) > 1),
            HeaderChecked =
                if not List.IsEmpty(RepeatedHeaders) then
                    error Error.Record(
                        "T212.DuplicateHeader",
                        "File '" & fileName & "' has repeated column name(s): " & Text.Combine(RepeatedHeaders, ", ") &
                        ". It is not a plain Trading 212 History export - remove it from the T212 Importer Source folder."
                    )
                else
                    Raw,
            Promoted = Table.PromoteHeaders(HeaderChecked, [PromoteAllScalars = true]),
            Cols = Table.ColumnNames(Promoted),
            TimeCol = List.First(List.Select(TimeColumns, (c) => List.Contains(Cols, c)), null),
            Missing = List.Difference(RequiredColumns, Cols),
            Unknown = List.Difference(Cols, KnownColumns),
            Checked =
                if TimeCol = null or not List.IsEmpty(Missing) then
                    error Error.Record(
                        "T212.UnrecognisedSchema",
                        "File '" & fileName & "' is not a recognised Trading 212 History export " &
                        "(it has no 'Time'/'Time (UTC)' column, or is missing: " & Text.Combine(Missing, ", ") & ")."
                    )
                else
                    Promoted,
            WithAllColumns = List.Accumulate(
                List.Difference(DataColumns, Cols),
                Checked,
                (state, c) => Table.AddColumn(state, c, each null, type nullable text)
            ),
            // Keep only the known T212 data columns plus this file's time
            // column BEFORE adding the helper columns below, so an unexpected
            // CSV column can never collide with a helper column name.
            KnownOnly = Table.SelectColumns(WithAllColumns, DataColumns & {TimeCol}),
            WithTime = Table.AddColumn(KnownOnly, "TimeRaw", (r) => Record.Field(r, TimeCol), type text),
            WithTimeColumn = Table.AddColumn(WithTime, "TimeColumn", each TimeCol, type text),
            WithUnknown = Table.AddColumn(WithTimeColumn, "UnknownColumns", each Text.Combine(Unknown, "; "), type text),
            Indexed = Table.AddIndexColumn(WithUnknown, "Line", 2, 1, Int64.Type),
            CsvRows = Table.SelectColumns(Indexed, OutputColumns),
            WithFile = Table.AddColumn(CsvRows, "File", each fileName, type text),
            WithAccount = Table.AddColumn(WithFile, "Account", each account, type text),
            WithPortfolio = Table.AddColumn(WithAccount, "Portfolio", each portfolio, type text),
            Result = Table.SelectColumns(WithPortfolio, FinalColumns),
            // an empty ("no activity") file still appears once, with a null Line
            EmptyFileRow = #table(FinalColumns, {{fileName, account, portfolio} & List.Repeat({null}, List.Count(OutputColumns))})
        in
            if IsEmpty or Table.RowCount(Raw) <= 1 then EmptyFileRow else Result,

    FilesFor = (acc as record) as list =>
        let
            Folder = if Text.EndsWith(acc[FolderPath], "\") then acc[FolderPath] else acc[FolderPath] & "\",
            All = Folder.Files(Folder),
            Direct = Table.SelectRows(
                All,
                each Text.Lower([Folder Path]) = Text.Lower(Folder)
                    and Text.Lower([Extension]) = ".csv"
                    and not Text.StartsWith([Name], "~$")
            ),
            // Folder.Files' own "Name" (the file name) is read here as a plain
            // value and passed into ParseFile as fileName - it never becomes a
            // column next to the CSV columns.
            FileRecords = Table.ToRecords(Table.SelectColumns(Direct, {"Name", "Content"}))
        in
            List.Transform(FileRecords, (f) => ParseFile(f[Content], f[Name], acc[Account], acc[Portfolio])),

    PerFileTables = List.Combine(List.Transform(Table.ToRecords(AccountFolders), FilesFor)),
    // The leading empty typed table keeps the column list even when both folders are empty.
    Result = Table.Combine({#table(FinalColumns, {})} & PerFileTables)
in
    Result
