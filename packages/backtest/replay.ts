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
    const idx = lastBarAtOrBefore(bars, sig.createdAt);
    if (idx < 0 || idx >= bars.length - 1) continue; // no data before the signal, or nothing after it
    const ttl = sig.ttlBars ?? cfg.ttlBars;
    const window = bars.slice(idx, Math.min(bars.length, idx + ttl + 3));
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
        signalIndex: t.signalIndex + idx,
        fillIndex: t.fillIndex === undefined ? undefined : t.fillIndex + idx,
        exitIndex: t.exitIndex === undefined ? undefined : t.exitIndex + idx,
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
