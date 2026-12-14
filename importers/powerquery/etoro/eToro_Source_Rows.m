// ============================================================
// eToro Source Rows          BUILD v1 2026-09-25
// The ONLY query in this workbook that reads files. Every other query
// references queries only (Excel's Formula Firewall rule learned on the
// IBKR workbook: one query must not both read a data source and
// reference another query).
//
// Reads every *.xlsx eToro account statement directly inside the ROLLING
// ACTIVE folder below (sub-folders and Excel lock files "~$..." are
// ignored). Normally that is just the latest YTD statement; around
// year-end it may also hold the final prior-year statement. Overlaps are
// de-duplicated later. Archived statements are never read.
// Edit the folder path below if your folder lives elsewhere.
//
// Output: one row per sheet row of the six statement sheets that matter,
// with the raw cell values in a list ("Cells"). No interpretation here.
// ============================================================
let
    SourceFolder = "<ETORO_IMPORTER_SOURCE_FOLDER>",
    WantedSheets = {"Account Summary", "Account Activity", "Closed Positions", "Holdings", "Dividends", "Financial Summary"},
    RequiredSheets = {"Account Summary", "Account Activity"},
    Columns = {"File", "Sheet", "Line", "Cells"},

    Folder = if Text.EndsWith(SourceFolder, "\") then SourceFolder else SourceFolder & "\",
    AllFiles = Folder.Files(Folder),
    Direct = Table.SelectRows(
        AllFiles,
        each Text.Lower([Folder Path]) = Text.Lower(Folder)
            and Text.Lower([Extension]) = ".xlsx"
            and not Text.StartsWith([Name], "~$")
    ),
    FileRecords = Table.ToRecords(Table.SelectColumns(Direct, {"Name", "Content"})),

    ParseFile = (content as binary, fileName as text) as table =>
        let
            Book = Excel.Workbook(content, null, true),
            SheetItems = Table.SelectRows(Book, each [Kind] = "Sheet"),
            Names = SheetItems[Name],
            Missing = List.Difference(RequiredSheets, Names),
            Checked =
                if not List.IsEmpty(Missing) then
                    error Error.Record(
                        "eToro.UnrecognisedStatement",
                        "File '" & fileName & "' is not an eToro account statement (missing sheet(s): " &
                        Text.Combine(Missing, ", ") & "). Remove it from the ETRO Importer Source folder."
                    )
                else
                    SheetItems,
            PerSheet = List.Transform(
                List.Select(WantedSheets, (s) => List.Contains(Names, s)),
                (s) =>
                    let
                        Data = Table.SelectRows(Checked, each [Name] = s){0}[Data],
                        Rows = List.Transform(Table.ToRecords(Data), Record.ToList),
                        N = List.Count(Rows)
                    in
                        Table.FromColumns(
                            {List.Repeat({fileName}, N), List.Repeat({s}, N), List.Numbers(1, N), Rows},
                            Columns
                        )
            )
        in
            Table.Combine({#table(Columns, {})} & PerSheet),

    PerFile = List.Transform(FileRecords, (f) => ParseFile(f[Content], f[Name])),
    // The leading empty typed table keeps the column list when the folder is empty.
    Result = Table.Combine({#table(Columns, {})} & PerFile)
in
    Result
