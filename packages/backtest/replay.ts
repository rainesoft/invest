/**
 * Replay recorded signals (e.g. rows from `trade_opportunities`) through the same fill model the
 * backtest uses. This grades the live LLM agents honestly: same costs, same conservative
 * same-bar rule, and no dependence on what resolve-outcomes happened to record.
 *
 * Unlike runBacktest, recorded signals may overlap in time, so each is simulated on its own and
 * the results are compounded in order of exit.
 */
import type { BacktestConfig, BacktestResult, Bar, EntryType, Side, Signal, TradeRecord } from "./types.ts";
import { DEFAULT_CONFIG } from "./types.ts";
import { runBacktest } from "./engine.ts";

const TIMEFRAME_MS: Record<string, number> = {
  "1m": 60_000,
  "5m": 300_000,
  "15m": 900_000,
  "30m": 1_800_000,
  "1h": 3_600_000,
  "4h": 14_400_000,
  "1d": 86_400_000,
  "1w": 604_800_000,
};

/** Bar length in ms for a timeframe label (30m when unknown). */
export function timeframeMs(tf: string): number {
  return TIMEFRAME_MS[tf.toLowerCase()] ?? TIMEFRAME_MS["30m"];
}

export interface RecordedSignal extends Signal {
  /** When the signal was created (ISO). It can fill from the first bar that OPENS after this. */
  createdAt: string;
}

/** Subset of a `trade_opportunities` row used for replay. */
export interface OpportunityRow {
  id?: string;
  side: string;
  created_at: string;
  entry_plan_json?: Record<string, unknown> | null;
  stop_plan_json?: Record<string, unknown> | null;
  take_profit_json?: Record<string, unknown> | null;
  confidence?: number | null;
}

const num = (x: unknown) => (typeof x === "number" ? x : typeof x === "string" && x.trim() !== "" ? Number(x) : NaN);

/**
 * Map a trade_opportunities row to a RecordedSignal, using the same fields resolve-outcomes reads.
 * Returns null when the row lacks usable levels.
 */
export function fromOpportunityRow(row: OpportunityRow, ttlBars?: number): RecordedSignal | null {
  const ep = row.entry_plan_json ?? {};
  const entry = num(ep.price ?? ep.limit_price ?? ep.entry_price ?? ep.suggested_entry_price);
  const stop = num(row.stop_plan_json?.stop ?? row.stop_plan_json?.stop_price);
  const tp = num(row.take_profit_json?.tp ?? row.take_profit_json?.tp1);
  // TP1 only matters to the PARTIAL_BREAKEVEN exit policy; the engine ignores it otherwise.
  const tp1 = num(row.take_profit_json?.tp1);
  const side = String(row.side).toUpperCase();
  const s: Side | null = side === "LONG" || side === "BULLISH" || side === "BUY" ? "LONG" : side === "SHORT" || side === "BEARISH" || side === "SELL" ? "SHORT" : null;
  if (!s || ![entry, stop, tp].every(Number.isFinite)) return null;
  const type = String(ep.type ?? ep.order_type ?? "").toLowerCase();
  const entryType: EntryType = type.includes("limit") ? "LIMIT" : type.includes("stop") ? "STOP" : "MARKET";
  return {
    createdAt: row.created_at,
    side: s,
    entryType,
    entry,
    stop,
    takeProfit: tp,
    ...(Number.isFinite(tp1) && tp1 !== tp ? { takeProfit1: tp1 } : {}),
    ttlBars,
    confidence: row.confidence ?? undefined,
    sourceId: row.id,
  };
}

/** Index of the last bar that opened at or before `iso` (-1 if none). Bars must be ascending. */
function lastBarAtOrBefore(bars: Bar[], iso: string): number {
  const t = Date.parse(iso);
  let lo = 0;
  let hi = bars.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (Date.parse(bars[mid].t) <= t) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

export function replaySignals(
  symbol: string,
  timeframe: string,
  bars: Bar[],
  signals: RecordedSignal[],
  config: Partial<BacktestConfig> = {},
): BacktestResult {
  const cfg: BacktestConfig = { ...DEFAULT_CONFIG, ...config };
  const trades: TradeRecord[] = [];
  for (const sig of signals) {
    // The signal was decided on the last CLOSED bar (its close is the reference price for limit and
    // stop validation). The bar still forming at creation is skipped: part of it happened before the
    // signal and its close was not yet known. Fills start from the first bar opening after creation.
    const forming = lastBarAtOrBefore(bars, sig.createdAt);
    if (forming < 0 || forming >= bars.length - 1) continue; // no data before the signal, or nothing after it
    const created = Date.parse(sig.createdAt);
    const tfMs = timeframeMs(timeframe);
    const closed = Date.parse(bars[forming].t) + tfMs <= created ? forming : forming - 1;
    if (closed < 0) continue; // no closed bar before the signal: its reference price is unknown
    const idx = closed;
    const ttl = sig.ttlBars ?? cfg.ttlBars;
    const after = bars.slice(forming + 1, Math.min(bars.length, forming + 1 + ttl + 2));
    const window = [bars[idx], ...after];
    // Window index k >= 1 is bars[forming + k].
    const toFull = (k: number | undefined) => (k === undefined ? undefined : k === 0 ? idx : forming + k);
    const one = runBacktest({
      symbol,
      timeframe,
      bars: window,
      strategy: (ctx) => (ctx.index === 0 ? sig : null),
      config: { ...cfg, warmupBars: 0, lookback: 1, startingEquity: 1 },
    });
    for (const t of one.trades) {
      // Re-index from the window back to the full series.
      trades.push({
        ...t,
        signalIndex: idx,
        fillIndex: toFull(t.fillIndex),
        exitIndex: toFull(t.exitIndex),
        ...(t.partialExit ? { partialExit: { ...t.partialExit, index: toFull(t.partialExit.index) as number } } : {}),
      });
    }
  }

  // Compound in order of exit (unfilled/invalid signals sort by signal time and do not move equity).
  const key = (t: TradeRecord) => Date.parse(t.exitTime ?? t.signalTime);
  trades.sort((a, b) => key(a) - key(b));
  let eq = cfg.startingEquity;
  const equity = bars.length ? [{ t: bars[0].t, equity: eq }] : [];
  let inMarket = 0;
  for (const t of trades) {
    if (t.fillIndex === undefined) {
      t.equityAfter = eq;
      continue;
    }
    eq = Math.max(0, eq * (1 + t.ret));
    t.equityAfter = eq;
    equity.push({ t: t.exitTime as string, equity: eq });
    inMarket += t.barsHeld;
  }

  return {
    symbol,
    timeframe,
    config: cfg,
    from: bars[0]?.t ?? "",
    to: bars[bars.length - 1]?.t ?? "",
    bars: bars.length,
    trades,
    equity,
    exposure: bars.length ? Math.min(1, inMarket / bars.length) : 0,
  };
}
