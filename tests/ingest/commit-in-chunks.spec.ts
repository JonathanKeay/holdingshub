// URL-length-safe batching of in() lookups (commit.ts, fix of 2026-12-17).
// The 2025 IBKR adoption run's read-back failed with "URI too long": 174
// source keys in one in() filter made a 10,068-character request path, and
// the API refuses paths above about 8,192 characters. These tests pin the
// batching rule against the URLs postgrest-js really builds.

import { describe, it, expect } from 'vitest';
import { PostgrestClient } from '@supabase/postgrest-js';
import { inChunks, encodedInListLength, IN_URL_BUDGET } from '@/lib/ingest/commit';

/** The encoded `c=in.(…)` value postgrest-js puts in the URL for these values. */
function realEncodedLength(values: string[]): number {
  const b = new PostgrestClient('http://127.0.0.1:54321/rest/v1').from('t').select('id').in('c', values) as unknown as { url: URL };
  const m = /[?&]c=([^&]*)/.exec(b.url.search);
  return m![1].length;
}

/** Real-shaped IBKR content keys (reserved and percent characters), plus a few with characters PostgREST quotes. */
function ibkrKeys(n: number): string[] {
  return Array.from({ length: n }, (_, i) => i % 50 === 0
    ? `ct:IBKR:cash|Other Fees|OTLY (ADR), fee ${i}|2025-06-10|-1.25|USD#1`
    : `ct:IBKR:cash|Withholding%20Tax|SYM${i}|2025-12-26%3B20%3A20%3A00|-0.${i}|USD#${1 + (i % 3)}`);
}
const uuid = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;

describe('inChunks', () => {
  it('measures a list exactly as postgrest-js encodes it', () => {
    for (const vs of [['a'], ibkrKeys(7), ['x,y', '(z)', 'p|q#r', 'plain'], Array.from({ length: 20 }, (_, i) => uuid(i))]) {
      expect(encodedInListLength(vs)).toBe(realEncodedLength(vs));
    }
  });

  it.each([
    ['1,000 IBKR content keys', ibkrKeys(1000)],
    ['1,000 transaction ids', Array.from({ length: 1000 }, (_, i) => uuid(i))],
  ])('%s: every value exactly once, in order, each batch within the budget and 200 values', (_l, values) => {
    const parts = inChunks(values);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.flat()).toEqual(values); // nothing omitted, nothing duplicated, order kept
    for (const p of parts) {
      expect(p.length).toBeGreaterThan(0);
      expect(p.length).toBeLessThanOrEqual(200);
      expect(realEncodedLength(p)).toBeLessThanOrEqual(IN_URL_BUDGET);
    }
  });

  it('drops exact repeats so a value can never be read twice', () => {
    const vs = ibkrKeys(300);
    const parts = inChunks([...vs, ...vs.slice(0, 120), vs[5]]);
    expect(parts.flat()).toEqual(vs);
  });

  it('returns no batch for no values, and refuses a value too long to send instead of cutting it', () => {
    expect(inChunks([])).toEqual([]);
    expect(() => inChunks(['ok', 'x'.repeat(IN_URL_BUDGET)])).toThrow(/too long/);
  });

  it('never puts more than 200 values in a batch, even when the budget would allow it', () => {
    const ids = Array.from({ length: 1000 }, (_, i) => uuid(i));
    const parts = inChunks(ids, 1_000_000);
    expect(parts.map((p) => p.length)).toEqual([200, 200, 200, 200, 200]);
    expect(parts.flat()).toEqual(ids);
  });

  it('fills a batch up to the budget but never beyond it', () => {
    const parts = inChunks(ibkrKeys(400), 1000);
    for (let i = 0; i < parts.length - 1; i++) {
      expect(realEncodedLength(parts[i])).toBeLessThanOrEqual(1000);
      expect(realEncodedLength([...parts[i], parts[i + 1][0]])).toBeGreaterThan(1000); // the next value did not fit
    }
  });
});
