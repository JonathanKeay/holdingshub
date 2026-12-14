// ============================================================
// eToro Settings
// Reads the Excel table "eToro_Settings" (sheet "Settings"):
//   Account | Portfolio | LastImportedUTC | Note
// Exactly one row. LastImportedUTC is the UTC time of the LAST eToro
// Account Activity row already dealt with in HoldingsHub, as text
// "yyyy-MM-dd HH:mm:ss". Only rows strictly AFTER it go to "eToro Import".
// After each import, copy the "Suggested next cutoff" from eToro Checks.
// ============================================================
let
    Source = Excel.CurrentWorkbook(){[Name = "eToro_Settings"]}[Content],
    NonBlank = Table.SelectRows(Source, each [Account] <> null and Text.Trim(Text.From([Account])) <> ""),
    ParseCutoff = (v as any) as datetime =>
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
                    "eToro.BadSetting",
                    "eToro_Settings: LastImportedUTC must be a UTC time written as yyyy-MM-dd HH:mm:ss " &
                    "(use 1900-01-01 00:00:00 to see everything as new)."
                )
            else
                Parsed,
    Result =
        if Table.RowCount(NonBlank) <> 1 then
            error Error.Record("eToro.BadSetting", "eToro_Settings must have exactly one row (one eToro account).")
        else
            let
                r = NonBlank{0},
                portfolio = Text.Trim(Text.From(r[Portfolio] ?? "")),
                cutoff = ParseCutoff(r[LastImportedUTC])
            in
                if portfolio = "" then
                    error Error.Record("eToro.BadSetting", "eToro_Settings: Portfolio is blank.")
                else
                    [
                        Account = Text.Trim(Text.From(r[Account])),
                        Portfolio = portfolio,
                        CutoffUtc = cutoff,
                        CutoffText = DateTime.ToText(cutoff, [Format = "yyyy-MM-dd HH:mm:ss", Culture = "en-US"])
                    ]
in
    Result
