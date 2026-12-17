// IBKR report time (broker ingestion step 2; v2 report coverage, 2026-12-17).
//
// IBKR-specific only. A v2 report states its period as trade dates and its
// generation time as a local wall-clock time without an offset. Every day
// boundary for an IBKR report is therefore evaluated in ONE time zone,
// America/New_York, with daylight saving applied by the time-zone database
// (luxon): the report period, its generation date and "today".
//
// Evidence for the zone (samples S2 and S3, 17 December 2026, Eastern
// Standard Time UTC-5): S3 states generation at 14:20:28 and reached the DEV
// intake folder at 19:22 UTC; S2's date dialog was captured at 19:08 UK time
// and its file states 14:09:08. No summer (daylight-saving) sample exists
// yet: that IBKR also writes Eastern Daylight Time in summer is an assumption
// recorded in the design document, not an observation.

import { DateTime } from 'luxon';

export const IBKR_TIME_ZONE = 'America/New_York';

/** Today's date in IBKR's time zone at the given instant ("YYYY-MM-DD"). */
export function ibkrToday(now: Date): string {
  const d = DateTime.fromJSDate(now).setZone(IBKR_TIME_ZONE).toISODate();
  if (!d) throw new Error('The current time cannot be expressed in IBKR\'s time zone');
  return d;
}

/**
 * The instant of an IBKR wall-clock time "YYYY-MM-DD;HH:MM:SS" in IBKR's time
 * zone, or null when it is not a valid time there: malformed, or a time that
 * does not exist because the clocks went forward (e.g. 02:30 on the second
 * Sunday of March). In the repeated hour when the clocks go back, the later
 * instant (standard time) is used: the stricter reading for the check that a
 * report was not generated in the future.
 */
export function ibkrLocalTimeToInstant(text: string): Date | null {
  const m = /^(\d{4}-\d{2}-\d{2});(\d{2}:\d{2}:\d{2})$/.exec(text);
  if (!m) return null;
  const iso = `${m[1]}T${m[2]}`;
  const d = DateTime.fromISO(iso, { zone: IBKR_TIME_ZONE });
  if (!d.isValid || d.toFormat("yyyy-MM-dd'T'HH:mm:ss") !== iso) return null;
  return d.toJSDate();
}
