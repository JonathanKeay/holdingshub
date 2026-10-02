// Watchlist helpers for scripts/price-streamer.ts's 2-minute ticker refresh.
//
// Kept here (not in the script) so they can be unit-tested: importing the
// script itself would start the streamer. No database, no network.
//
// - syncLiveSubscriptions: keeps the Finnhub WebSocket's subscriptions in
//   step with the currently-held US tickers while the socket stays open.
//   Before this, subscriptions were only sent when the socket first opened,
//   so a ticker imported while the streamer was running never received live
//   prices until a restart.
// - selectSeedCandidates: which US tickers get a one-off REST price. Newly
//   held tickers with a stale price are seeded once (unchanged behaviour);
//   held tickers with no valid price at all are retried on every refresh
//   until one is written. Tickers that already have a price are not re-seeded.

export const SOCKET_OPEN = 1; // WebSocket.OPEN

export type LiveSocket = { readyState: number; send(data: string): void };

export function diffWatchlist(current: Iterable<string>, next: readonly string[]): { added: string[]; removed: string[] } {
  const cur = new Set(current);
  const nxt = new Set(next);
  return {
    added: next.filter((t, i) => !cur.has(t) && next.indexOf(t) === i),
    removed: Array.from(cur).filter((t) => !nxt.has(t)),
  };
}

// Mutates `subscribed` to match `next` when the socket is open. When it is
// not open, nothing is sent: the reconnect path subscribes the current list.
export function syncLiveSubscriptions(
  socket: LiveSocket | null,
  subscribed: Set<string>,
  next: readonly string[],
  log: (msg: string) => void = console.log
): { added: string[]; removed: string[] } {
  if (!socket || socket.readyState !== SOCKET_OPEN) return { added: [], removed: [] };
  const { added, removed } = diffWatchlist(subscribed, next);
  for (const t of added) {
    socket.send(JSON.stringify({ type: 'subscribe', symbol: t }));
    subscribed.add(t);
  }
  for (const t of removed) {
    socket.send(JSON.stringify({ type: 'unsubscribe', symbol: t }));
    subscribed.delete(t);
  }
  if (added.length) log(`[ws] subscribed: ${added.join(', ')}`);
  if (removed.length) log(`[ws] unsubscribed: ${removed.join(', ')}`);
  return { added, removed };
}

export function selectSeedCandidates(opts: {
  held: readonly string[];
  added: readonly string[];
  hasPrice: (t: string) => boolean;
  isStale: (t: string) => boolean;
}): string[] {
  const { held, added, hasPrice, isStale } = opts;
  const addedSet = new Set(added);
  return held.filter((t, i) => held.indexOf(t) === i && ((addedSet.has(t) && isStale(t)) || !hasPrice(t)));
}
