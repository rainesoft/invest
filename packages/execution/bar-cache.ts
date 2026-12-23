// Closed higher-timeframe bars from the market_data_pti cache, without a MetaApi call.
//
// The cache has no write time, so a cached bar cannot say how old its values are. One case is
// safe all the same: when the newest cached row is the bar that is forming right now, it was
// written after the previous bar closed, so every earlier row was written (or overwritten) with
// its final values. The closed bars can then be served from the cache. In any other case the
// caller fetches live.

/**
 * Can a cached series stand in for live data (the fallback after a failed live fetch)? Its newest
 * row must be the bar forming now. Then every earlier row was written, or overwritten, after it
 * closed, so its values are final. A newest row that is the last closed bar may have been written
 * while it was still forming (23 Dec 11:31: an 11:00 XAUUSD bar with a quarter of its volume), so
 * it is not served. Non-crypto markets are closed at the weekend, so up to 72h is accepted then.
 */
export function cacheIsCurrent(symbol: string, barMs: number, latestTs: number, now: Date = new Date()): boolean {
  const age = now.getTime() - latestTs;
  if (!Number.isFinite(age) || age < 0) return false;
  const day = now.getUTCDay();
  if ((day === 0 || day === 6) && !/BTC|ETH|XRP|SOL|ADA/.test(symbol)) return age < 72 * 3_600_000;
  return age < barMs;
}

export interface CachedBarRow {
  ts: string;
  o: number | string;
  h: number | string;
  l: number | string;
  c: number | string;
  v: number | string | null;
}

export interface ClosedBar {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

/**
 * Closed bars, oldest first, from cache rows sorted newest first; or null when the cache cannot
 * be trusted: no rows, the newest row is not the forming bar, or fewer than `limit - 1` closed
 * bars (indicators such as EMA 200 need the full history).
 */
export function closedBarsFromCache(
  rowsNewestFirst: CachedBarRow[] | null | undefined,
  barMs: number,
  limit: number,
  now: Date = new Date(),
): ClosedBar[] | null {
  if (!rowsNewestFirst || rowsNewestFirst.length === 0 || !(barMs > 0)) return null;
  const newestOpen = Date.parse(rowsNewestFirst[0].ts);
  if (!Number.isFinite(newestOpen)) return null;
  const age = now.getTime() - newestOpen;
  // The newest row must be the bar open right now: opened within the last bar length.
  if (age < 0 || age >= barMs) return null;
  const closed = rowsNewestFirst.slice(1);
  if (closed.length < Math.max(1, limit - 1)) return null;
  return closed.reverse().map((b) => ({
    t: b.ts, o: Number(b.o), h: Number(b.h), l: Number(b.l), c: Number(b.c), v: Number(b.v ?? 0),
  }));
}
