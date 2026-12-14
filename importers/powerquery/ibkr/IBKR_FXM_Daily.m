// ============================================================
// IBKR FXM Daily
// Derives one HoldingsHub FXM (Foreign Exchange Movement) import row
// per AccountAlias + calendar-date group, from "IBKR Forex PL Staging"'s
// output table. Does not re-parse the source file itself — this is a
// pure cross-query reference.
//
// Design rule: sum ALL RealizedP/L values for a given (AccountAlias,
// calendar date) group FIRST, at full precision, and only THEN decide
// whether to keep or omit the group — omit ONLY when the summed value
// is exactly zero. Individual small source rows are never discarded
// before summing.
//
// Calendar date handling: taken directly from the recorded DateTime
// text, no timezone conversion. Handles both the normal
// "YYYY-MM-DD;HH:MM:SS" shape and a bare "YYYY-MM-DD" (<IBKR_TRD_ACCOUNT_ALIAS>'s
// "Net cash activity" row has no time part; its RealizedP/L is 0, so it
// does not affect any FXM total, but the date-parsing logic must not
// error on it).
//
// IBKR-specific only. Output is unioned into IBKR Combined Transactions
// — this query is not itself the final import file.
// ============================================================
let
    // ---- Cross-query reference: the existing, unchanged, already-
    //      validated staging query. NOT a file path — this is Power
    //      Query's normal by-name reference to another query's result. ----
    Source = #"IBKR Forex PL Staging",

    // ---- Account mapping (kept identical to the other two queries —
    //      do not hardcode one portfolio across the whole workbook) ----
    AccountMap = #table(
        {"AccountAlias", "portfolio"},
        {
            {"<IBKR_ISA_ACCOUNT_ALIAS>",    "IBKR ISA STK"},
            {"<IBKR_TRD_ACCOUNT_ALIAS>", "IBKR TRD STK"}
        }
    ),

    MapPortfolio = (accountAlias as text) as text =>
        let
            m = Table.SelectRows(AccountMap, each [AccountAlias] = accountAlias)
        in
            if Table.RowCount(m) = 0 then
                error Error.Record(
                    "IBKR.UnknownAccount",
                    "Unknown AccountAlias '" & accountAlias & "' encountered in FXM Daily aggregation — hard error."
                )
            else
                m{0}[portfolio],

    // Calendar date only — no timezone conversion, no time-of-day kept.
    CalendarDateOf = (dt as text) as text =>
        let trimmed = Text.Trim(dt)
        in if Text.Contains(trimmed, ";") then Text.BeforeDelimiter(trimmed, ";") else trimmed,

    WithCalendarDate = Table.AddColumn(Source, "CalendarDate", each CalendarDateOf([DateTime]), type text),

    // Group by AccountAlias + calendar date. Sum ALL RealizedP/L values in
    // the group (full precision, every row, before any materiality
    // decision) and keep the underlying row count for the audit note.
    Grouped = Table.Group(
        WithCalendarDate,
        {"AccountAlias", "CalendarDate"},
        {
            {"DailyRealizedPL", each List.Sum([#"RealizedP/L"]), type number},
            {"RowCount", each Table.RowCount(_), Int64.Type}
        }
    ),

    // Omit a group ONLY when its final summed value is exactly zero.
    NonZero = Table.SelectRows(Grouped, each [DailyRealizedPL] <> 0),

    WithMappedFields = Table.AddColumn(NonZero, "_row", each
        [
            portfolio         = MapPortfolio([AccountAlias]),
            ticker            = "CASH.GBP",
            transaction_type  = "FXM",
            date_time         = [CalendarDate] & "T00:00:00+00:00",
            quantity          = 1,
            price             = [DailyRealizedPL],
            fee               = 0,
            fxrate            = null,
            cash_value        = [DailyRealizedPL],
            notes             = "IBKR realised FX movement (" & Text.From([RowCount]) & " events)"
        ]
    ),

    Expanded = Table.ExpandRecordColumn(
        WithMappedFields, "_row",
        {"portfolio", "ticker", "transaction_type", "date_time", "quantity", "price", "fee", "fxrate", "cash_value", "notes"}
    ),

    Result = Table.Sort(Expanded, {{"date_time", Order.Ascending}, {"portfolio", Order.Ascending}})
in
    Result
