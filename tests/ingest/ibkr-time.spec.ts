// IBKR report time: one time zone (America/New_York) with daylight saving,
// for the report period, its generation time and "today".

import { describe, it, expect } from 'vitest';
import { ibkrToday, ibkrLocalTimeToInstant, IBKR_TIME_ZONE } from '@/lib/ingest/adapters/ibkrTime';

describe('IBKR time zone', () => {
  it('is New York', () => expect(IBKR_TIME_ZONE).toBe('America/New_York'));

  it('today changes at midnight New York time, in winter (UTC-5) and summer (UTC-4)', () => {
    expect(ibkrToday(new Date('2026-12-18T04:59:59Z'))).toBe('2026-12-17');
    expect(ibkrToday(new Date('2026-12-18T05:00:00Z'))).toBe('2026-12-18');
    expect(ibkrToday(new Date('2026-07-02T03:59:59Z'))).toBe('2026-07-01');
    expect(ibkrToday(new Date('2026-07-02T04:00:00Z'))).toBe('2026-07-02');
    // Late evening in the UK is still the previous day in New York.
    expect(ibkrToday(new Date('2026-12-18T01:00:00Z'))).toBe('2026-12-17');
  });

  it('around the daylight-saving changes (8 March and 1 November 2026)', () => {
    expect(ibkrToday(new Date('2026-03-08T04:59:59Z'))).toBe('2026-03-07'); // still EST
    expect(ibkrToday(new Date('2026-03-08T05:00:00Z'))).toBe('2026-03-08');
    expect(ibkrToday(new Date('2026-03-09T03:59:59Z'))).toBe('2026-03-08'); // now EDT
    expect(ibkrToday(new Date('2026-03-09T04:00:00Z'))).toBe('2026-03-09');
    expect(ibkrToday(new Date('2026-11-01T03:59:59Z'))).toBe('2026-10-31'); // still EDT
    expect(ibkrToday(new Date('2026-11-01T04:00:00Z'))).toBe('2026-11-01');
    expect(ibkrToday(new Date('2026-11-02T04:59:59Z'))).toBe('2026-11-01'); // now EST
    expect(ibkrToday(new Date('2026-11-02T05:00:00Z'))).toBe('2026-11-02');
  });

  it('a generation time is converted with the offset in force on that date', () => {
    expect(ibkrLocalTimeToInstant('2026-12-17;14:20:28')!.toISOString()).toBe('2026-12-17T19:20:28.000Z'); // S3, EST
    expect(ibkrLocalTimeToInstant('2026-07-01;12:00:00')!.toISOString()).toBe('2026-07-01T16:00:00.000Z'); // EDT
    expect(ibkrLocalTimeToInstant('2026-03-08;01:59:59')!.toISOString()).toBe('2026-03-08T06:59:59.000Z');
    expect(ibkrLocalTimeToInstant('2026-03-08;03:00:00')!.toISOString()).toBe('2026-03-08T07:00:00.000Z');
  });

  it('a time that does not exist (clocks forward) is invalid; the repeated hour uses the later instant', () => {
    expect(ibkrLocalTimeToInstant('2026-03-08;02:30:00')).toBeNull();
    expect(ibkrLocalTimeToInstant('2026-11-01;01:30:00')!.toISOString()).toBe('2026-11-01T06:30:00.000Z');
  });

  it('malformed text is invalid', () => {
    for (const t of ['', '2026-12-17 14:20:28', '2026-12-17;14:20', '2026-02-30;10:00:00', '2026-12-17;24:00:00', '2026-12-17;14:60:00']) {
      expect(ibkrLocalTimeToInstant(t), t).toBeNull();
    }
  });
});
