/**
 * Download long candle history from the MetaApi market-data API, for backtests.
 *
 * MetaApi returns at most 1000 candles per call and loads BACKWARDS from `startTime`, so we page
 * from now towards `from`. The token and account id are passed in by the caller (a GitHub Actions
 * job reads them from repository secrets); this module never logs them.
 *
 * Runs on Node >= 22.18 and Deno: it only needs `fetch`.
 */
import type { Bar } from "./types.ts";
import { cleanBars } from "./data.ts";
import { timeframeMs } from "./replay.ts";

/** Broker names to try for our symbols (same list as packages/execution). */
export const BROKER_SYMBOL_ALIASES: Record<string, string[]> = {
  NAS100: ["NAS100", "USTEC", "USTECm", "USTEC_m", "NAS100m"],
  GER30: ["GER30", "DE30", "DE30m", "DE30_m", "GER30m", "GER40"],
  SPX500: ["SPX500", "US500", "US500m", "US500_m", "SPX500m"],
  JP225: ["JP225", "JP225m", "NIKKEI", "JPN225"],
  US30: ["US30", "US30m", "DJ30", "WS30"],
  UKOIL: ["UKOIL", "UKOILm", "BRENT"],
  USOIL: ["USOIL", "USOILm", "WTI"],
};

export interface HistoryOptions {
  token: string;
  accountId: string;
  /** MetaApi region, e.g. "london" or "new-york". */
  region: string;
  /** Oldest bar wanted (ISO). */
  from: string;
  /** Newest bar wanted (ISO); defaults to now. */
  to?: string;
  /** Candles per request (MetaApi maximum: 1000). */
  pageSize?: number;
  /** Injected for tests. */
  fetchImpl?: typeof fetch;
  /** Pause between requests in ms, to stay inside MetaApi rate limits. */
  pauseMs?: number;
  log?: (msg: string) => void;
}

interface Candle {
  time: string;
  open: number;
  high: number;
  low: number;
  close: number;
  tickVolume?: number;
  volume?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One page of candles ending at or before `startTime` (oldest first after sorting). */
async function fetchPage(
  brokerSymbol: string,
  timeframe: string,
  startTime: string,
  o: HistoryOptions,
): Promise<Bar[]> {
  const f = o.fetchImpl ?? fetch;
  const base = `https://mt-market-data-client-api-v1.${o.region}.agiliumtrade.ai`;
  const url = `${base}/users/current/accounts/${encodeURIComponent(o.accountId)}/historical-market-data/symbols/` +
    `${encodeURIComponent(brokerSymbol)}/timeframes/${timeframe}/candles?startTime=${encodeURIComponent(startTime)}` +
    `&limit=${o.pageSize ?? 1000}`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await f(url, { headers: { "auth-token": o.token } });
    if (res.ok) {
      const rows = (await res.json()) as Candle[];
      return (Array.isArray(rows) ? rows : []).map((c) => ({
        t: new Date(c.time).toISOString(),
        o: Number(c.open),
        h: Number(c.high),
        l: Number(c.low),
        c: Number(c.close),
        v: Number(c.tickVolume ?? c.volume ?? 0) || 0,
      }));
    }
    // 429 and 5xx are worth retrying; anything else (404 unknown symbol, 401) is not.
    if (res.status !== 429 && res.status < 500) {
      throw new Error(`MetaApi ${res.status} for ${brokerSymbol} ${timeframe}`);
    }
    await sleep(2000 * 2 ** attempt);
  }
  throw new Error(`MetaApi kept failing for ${brokerSymbol} ${timeframe}`);
}

/**
 * All bars for `symbol` between `from` and `to`, oldest first. Tries each broker alias until one
 * returns data. Stops when a page adds nothing older (start of the broker's history).
 */
export async function fetchHistory(symbol: string, timeframe: string, o: HistoryOptions): Promise<Bar[]> {
  const log = o.log ?? (() => {});
  const fromMs = Date.parse(o.from);
  const toIso = o.to ?? new Date().toISOString();
  const stepMs = timeframeMs(timeframe);
  const candidates = BROKER_SYMBOL_ALIASES[symbol.toUpperCase()] ?? [symbol];

  for (const brokerSymbol of candidates) {
    let first: Bar[];
    try {
      first = await fetchPage(brokerSymbol, timeframe, toIso, o);
    } catch (e) {
      log(`${symbol} ${timeframe}: ${brokerSymbol} failed (${(e as Error).message}); trying next alias`);
      continue;
    }
    if (first.length === 0) continue;

    const all: Bar[] = [...first];
    let oldest = Math.min(...first.map((b) => Date.parse(b.t)));
    let pages = 1;
    while (oldest > fromMs) {
      if (o.pauseMs) await sleep(o.pauseMs);
      let page: Bar[];
      try {
        page = await fetchPage(brokerSymbol, timeframe, new Date(oldest - stepMs).toISOString(), o);
      } catch (e) {
        // MetaApi errors (rather than returning []) when asked for candles before the start of the
        // broker's history; keep what we have.
        log(`${symbol} ${timeframe}: stopped paging at ${new Date(oldest).toISOString()} (${(e as Error).message})`);
        break;
      }
      const older = page.filter((b) => Date.parse(b.t) < oldest);
      if (older.length === 0) break;
      all.push(...older);
      oldest = Math.min(...older.map((b) => Date.parse(b.t)));
      pages++;
    }
    const bars = cleanBars(all).filter((b) => Date.parse(b.t) >= fromMs && b.t <= toIso);
    log(`${symbol} ${timeframe}: ${bars.length} bars via ${brokerSymbol} in ${pages} pages (${bars[0]?.t ?? "-"} → ${bars.at(-1)?.t ?? "-"})`);
    return bars;
  }
  log(`${symbol} ${timeframe}: no data from any alias`);
  return [];
}

/** CSV the CLI and parseCsvBars read back. */
export function barsToCsv(bars: readonly Bar[]): string {
  return ["time,open,high,low,close,volume", ...bars.map((b) => `${b.t},${b.o},${b.h},${b.l},${b.c},${b.v}`)].join("\n") + "\n";
}

/** Drop the newest bar when it is still forming at `now`. */
export function dropFormingBar(bars: Bar[], timeframe: string, now = Date.now()): Bar[] {
  const last = bars.at(-1);
  if (last && Date.parse(last.t) + timeframeMs(timeframe) > now) return bars.slice(0, -1);
  return bars;
}
