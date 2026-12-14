// ============================================================
// T212 Settings
// Reads the Excel table "T212_Settings" (sheet "Settings"):
//   Account | LastImportedUTC | Note
// LastImportedUTC is the UTC time of the LAST T212 row already imported
// into HoldingsHub for that account, as text "yyyy-MM-dd HH:mm:ss".
// Only rows strictly AFTER it go to "T212 Import". After each import,
// copy the "Suggested next cutoff" from T212 Checks into this table.
// ============================================================
let
    Source = Excel.CurrentWorkbook(){[Name = "T212_Settings"]}[Content],
    NonBlank = Table.SelectRows(Source, each [Account] <> null and Text.Trim(Text.From([Account])) <> ""),
    ParseCutoff = (account as text, v as any) as datetime =>
        let
            Parsed =
                if v is datetime then v
                else if v is date then DateTime.From(v)
                else if v is number then DateTime.From(v)
                else if v is text then
                    try DateTime.FromText(Text.Trim(v), [Format = "yyyy-MM-dd HH:mm:ss", Culture = "en-US"]) otherwise null
                else null
        in
            if Parsed = null then
                error Error.Record(
                    "T212.BadSetting",
                    "T212_Settings: LastImportedUTC for account '" & account &
                    "' must be a UTC time written as yyyy-MM-dd HH:mm:ss (use 1900-01-01 00:00:00 to import everything)."
                )
            else
                Parsed,
    Typed = Table.FromRecords(
        List.Transform(
            Table.ToRecords(NonBlank),
            (r) =>
                let
                    acc = Text.Upper(Text.Trim(Text.From(r[Account]))),
                    cutoff = ParseCutoff(acc, r[LastImportedUTC])
                in
                    [
                        Account = acc,
                        CutoffUtc = cutoff,
                        CutoffText = DateTime.ToText(cutoff, [Format = "yyyy-MM-dd HH:mm:ss", Culture = "en-US"])
                    ]
        ),
        type table [Account = text, CutoffUtc = datetime, CutoffText = text]
    ),
    Duplicates = List.Select(List.Distinct(Typed[Account]), (a) => List.Count(List.Select(Typed[Account], each _ = a)) > 1),
    Result =
        if not List.IsEmpty(Duplicates) then
            error Error.Record("T212.BadSetting", "T212_Settings lists account(s) more than once: " & Text.Combine(Duplicates, ", "))
        else
            Typed
in
    Result
