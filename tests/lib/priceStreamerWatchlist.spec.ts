// PRICE STREAMER WATCHLIST REFRESH
//
// Root cause (EL, 2026-10-02): scripts/price-streamer.ts refreshed its ticker
// list every 2 minutes, but only subscribed to the Finnhub WebSocket when the
// socket first opened, and seeded a newly-added ticker exactly once. A ticker
// imported while the streamer was running therefore never got live prices,
// and got no price at all if that single REST seed failed.
//
// These tests drive the extracted helpers through simulated refresh cycles.
// No database, no network.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  SOCKET_OPEN,
  diffWatchlist,
  syncLiveSubscriptions,
  selectSeedCandidates,
  type LiveSocket,
} from '../../src/lib/priceStreamerWatchlist';

function fakeSocket(readyState = SOCKET_OPEN) {
  const sent: { type: string; symbol: string }[] = [];
  const socket: LiveSocket = { readyState, send: (d) => sent.push(JSON.parse(d)) };
  return { socket, sent };
}
const quiet = () => {};

describe('live subscriptions while the WebSocket is open', () => {
  it('subscribes a newly-held US ticker without a restart', () => {
    const { socket, sent } = fakeSocket();
    const subscribed = new Set(['AAPL', 'MSFT']); // subscribed when the socket opened

    syncLiveSubscriptions(socket, subscribed, ['AAPL', 'MSFT', 'EL'], quiet);

    expect(sent).toEqual([{ type: 'subscribe', symbol: 'EL' }]);
    expect(subscribed.has('EL')).toBe(true);
  });

  it('unsubscribes a ticker that is no longer held', () => {
    const { socket, sent } = fakeSocket();
    const subscribed = new Set(['AAPL', 'GONE']);

    syncLiveSubscriptions(socket, subscribed, ['AAPL'], quiet);

    expect(sent).toEqual([{ type: 'unsubscribe', symbol: 'GONE' }]);
    expect([...subscribed]).toEqual(['AAPL']);
  });

  it('sends nothing when the list is unchanged', () => {
    const { socket, sent } = fakeSocket();
    syncLiveSubscriptions(socket, new Set(['AAPL']), ['AAPL'], quiet);
    expect(sent).toEqual([]);
  });

  it('sends nothing while disconnected (the reconnect path subscribes the current list)', () => {
    const { socket, sent } = fakeSocket(3 /* CLOSED */);
    const subscribed = new Set(['AAPL']);
    syncLiveSubscriptions(socket, subscribed, ['AAPL', 'EL'], quiet);
    syncLiveSubscriptions(null, subscribed, ['AAPL', 'EL'], quiet);
    expect(sent).toEqual([]);
    expect([...subscribed]).toEqual(['AAPL']);
  });

  it('logs subscribe/unsubscribe actions with the ticker names', () => {
    const { socket } = fakeSocket();
    const logs: string[] = [];
    syncLiveSubscriptions(socket, new Set(['GONE']), ['EL'], (m) => logs.push(m));
    expect(logs).toEqual(['[ws] subscribed: EL', '[ws] unsubscribed: GONE']);
  });

  it('diffWatchlist ignores duplicates', () => {
    expect(diffWatchlist(['A'], ['A', 'B', 'B'])).toEqual({ added: ['B'], removed: [] });
  });
});

describe('seed selection across refresh cycles', () => {
  // Models the streamer's state: which tickers have a valid price row, which
  // were seen before, and a Finnhub REST endpoint that may fail.
  function simulate(opts: { priced: string[]; refreshes: string[][]; failFirst?: Record<string, number> }) {
    const priced = new Set(opts.priced);
    const seen = new Set(opts.refreshes[0]);
    const failsLeft = { ...(opts.failFirst ?? {}) };
    const restCalls: string[] = [];
    for (const held of opts.refreshes.slice(1)) {
      const added = held.filter((t) => !seen.has(t));
      held.forEach((t) => seen.add(t));
      const toSeed = selectSeedCandidates({
        held,
        added,
        hasPrice: (t) => priced.has(t),
        isStale: (t) => !priced.has(t), // priced rows are fresh in this model
      });
      for (const t of toSeed) {
        restCalls.push(t);
        if ((failsLeft[t] ?? 0) > 0) failsLeft[t]--;
        else priced.add(t);
      }
    }
    return { restCalls, priced };
  }

  it('retries an unpriced new ticker on later refreshes until a price exists', () => {
    const held = ['AAPL', 'EL'];
    const { restCalls, priced } = simulate({
      priced: ['AAPL'],
      refreshes: [['AAPL'], held, held, held, held, held],
      failFirst: { EL: 2 }, // e.g. two HTTP 429s
    });
    expect(restCalls).toEqual(['EL', 'EL', 'EL']); // fail, fail, success, then stops
    expect(priced.has('EL')).toBe(true);
  });

  it('pre-fix behaviour for comparison: a one-shot seed leaves EL unpriced forever', () => {
    // Old rule: seed only tickers added in this refresh.
    const priced = new Set(['AAPL']);
    const seen = new Set(['AAPL']);
    const calls: string[] = [];
    let fails = 1;
    for (const held of [['AAPL', 'EL'], ['AAPL', 'EL'], ['AAPL', 'EL']]) {
      const added = held.filter((t) => !seen.has(t));
      held.forEach((t) => seen.add(t));
      for (const t of added) { calls.push(t); if (fails-- > 0) continue; priced.add(t); }
    }
    expect(calls).toEqual(['EL']);
    expect(priced.has('EL')).toBe(false);
  });

  it('never re-seeds a ticker that already has a valid price', () => {
    const held = ['AAPL', 'MSFT'];
    const { restCalls } = simulate({ priced: held, refreshes: [held, held, held, held] });
    expect(restCalls).toEqual([]);
  });

  it('a newly-held ticker with a fresh price is not seeded; with a stale price, seeded once', () => {
    const base = { held: ['AAPL', 'EL'], added: ['EL'], hasPrice: () => true };
    expect(selectSeedCandidates({ ...base, isStale: () => false })).toEqual([]);
    expect(selectSeedCandidates({ ...base, isStale: (t) => t === 'EL' })).toEqual(['EL']);
    // next refresh: EL no longer "added", has a price -> not seeded again
    expect(selectSeedCandidates({ ...base, added: [], isStale: () => true })).toEqual([]);
  });

  it('only seeds tickers that are still held', () => {
    expect(
      selectSeedCandidates({ held: ['AAPL'], added: [], hasPrice: (t) => t === 'AAPL', isStale: () => true })
    ).toEqual([]);
  });
});

describe('price-streamer wiring (source check; importing the script would start it)', () => {
  const src = readFileSync(resolve(__dirname, '../../scripts/price-streamer.ts'), 'utf8');
  const refresh = src.slice(src.indexOf('setInterval(async () => {'), src.indexOf('}, 120_000);'));

  it('keeps the 2-minute refresh cadence', () => {
    expect(src.match(/\}, 120_000\);/g)).toHaveLength(1);
  });

  it('the refresh syncs live subscriptions and selects seeds via the helpers', () => {
    expect(refresh).toMatch(/syncLiveSubscriptions\(ws, subscribedUS, nextUS\)/);
    expect(refresh).toMatch(/selectSeedCandidates\(/);
  });

  it('the refresh logs failures instead of swallowing them', () => {
    expect(refresh).not.toMatch(/catch \{ \/\* ignore/);
    expect(refresh).toMatch(/console\.error\('\[watchlist\] refresh failed/);
  });

  it('the reconnect path re-subscribes the current list', () => {
    expect(src).toMatch(/subscribedUS = new Set\(tickersUS\);/);
  });
});
