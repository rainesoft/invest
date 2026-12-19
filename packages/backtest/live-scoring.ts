/**
 * Scores live signals (invest.trade_opportunities) with the backtest harness's fill and exit
 * model, so the live track record and the backtests use one honest rule set:
 *
 * - fills only from the first bar that opens after the signal was created; limit orders fill on
 *   touch, never before;
 * - bar-close stops with a catastrophic intrabar stop, scored at the real exit price (a loss can
 *   be worse than -1R);
 * - when one bar touches both the target and an intrabar stop, the stop wins (WORST);
 * - a round-trip spread plus slippage is charged in R on every filled trade;
 * - a trade still open at the time-to-live is closed and marked to market.
 *
 * Pure: no I/O. resolve-outcomes loads the bars and writes the result.
 */
import type { Bar, TradeRecord } from "./types.ts";
import { fromOpportunityRow, replaySignals, type OpportunityRow } from "./replay.ts";

export interface SymbolCost {
  /** Typical round-trip spread in price units on a standard (non-raw) account. */
  spread: number;
  /** Slippage per side in basis points of price. */
  slippageBps: number;
}

/**
 * Conservative cost estimates per symbol. These are deliberately on the high side of typical
 * retail spreads: an edge that only exists with tight spreads is not an edge for subscribers.
 * Unknown symbols fall back to DEFAULT_COST_BPS of price.
 */
export const SYMBOL_COSTS: Record<string, SymbolCost> = {
  XAUUSD: { spread: 0.35, slippageBps: 1 },
  XAGUSD: { spread: 0.035, slippageBps: 1.5 },
  UKOIL: { spread: 0.06, slippageBps: 1.5 },
  USOIL: { spread: 0.06, slippageBps: 1.5 },
  US30: { spread: 3.0, slippageBps: 1 },
  NAS100: { spread: 2.0, slippageBps: 1 },
  USTEC: { spread: 2.0, slippageBps: 1 },
  SPX500: { spread: 0.6, slippageBps: 1 },
  US500: { spread: 0.6, slippageBps: 1 },
  BTCUSD: { spread: 25, slippageBps: 2 },
  ETHUSD: { spread: 2.5, slippageBps: 2 },
  EURUSD: { spread: 0.00012, slippageBps: 0.5 },
  GBPUSD: { spread: 0.00015, slippageBps: 0.5 },
  AUDUSD: { spread: 0.00014, slippageBps: 0.5 },
  NZDUSD: { spread: 0.0002, slippageBps: 0.5 },
  USDJPY: { spread: 0.015, slippageBps: 0.5 },
  USDCHF: { spread: 0.00018, slippageBps: 0.5 },
  USDCAD: { spread: 0.0002, slippageBps: 0.5 },
  EURJPY: { spread: 0.025, slippageBps: 0.5 },
  GBPJPY: { spread: 0.035, slippageBps: 0.5 },
  AUDJPY: { spread: 0.025, slippageBps: 0.5 },
  CADJPY: { spread: 0.03, slippageBps: 0.5 },
  EURGBP: { spread: 0.00018, slippageBps: 0.5 },
};

/** Round-trip cost for symbols not in SYMBOL_COSTS, in basis points of price. */
export const DEFAULT_COST_BPS = 4;

export function costFor(symbol: string, price: number): SymbolCost {
  const known = SYMBOL_COSTS[symbol.toUpperCase()];
  if (known) return known;
  return { spread: (price * DEFAULT_COST_BPS) / 10_000, slippageBps: 1 };
}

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

export function timeframeMs(tf: string): number {
  return TIMEFRAME_MS[tf.toLowerCase()] ?? TIMEFRAME_MS["30m"];
}

/** Default bars a signal stays valid, pending or open (the "20-period horizon"). */
export const DEFAULT_TTL_BARS = 20;

/**
 * Status values written back to trade_opportunities. UNFILLED and INVALID orders are EXPIRED
 * with a null r_multiple, so averages count only trades that actually filled.
 */
export type ScoredStatus = "WON" | "LOST" | "EXPIRED";

export interface LiveScore {
  status: ScoredStatus;
  /** Net R after costs; null when the order never filled. */
  r_multiple: number | null;
  gross_r: number | null;
  cost_r: number | null;
  filled_at: string | null;
  fill_price: number | null;
  closed_at: string;
  exit_price: number | null;
  /** TAKE_PROFIT, STOP_CLOSE, STOP_INTRABAR, CATASTROPHIC, TTL, UNFILLED or INVALID. */
  exit_reason: string;
}

export interface ScoreInput extends OpportunityRow {
  symbol: string;
  timeframe?: string | null;
}

/**
 * Score one signal against bars of its timeframe (ascending, already cleaned, may start before
 * the signal). Returns null while the outcome is not known yet (the trade is still pending or
 * open within its time-to-live, or the bars after it have not arrived). Returns an EXPIRED
 * "UNSCOREABLE" result for rows without usable levels, so they are not retried forever.
 */
export function scoreOpportunity(row: ScoreInput, bars: Bar[], now: Date = new Date()): LiveScore | null {
  const tf = (row.timeframe ?? "30m").toLowerCase();
  const maxHold = Number((row.entry_plan_json as Record<string, unknown> | null)?.max_holding_bars);
  const ttl = Number.isFinite(maxHold) && maxHold > 0 ? Math.round(maxHold) : DEFAULT_TTL_BARS;
  const sig = fromOpportunityRow(row, ttl);
  if (!sig) {
    return {
      status: "EXPIRED", r_multiple: null, gross_r: null, cost_r: null, filled_at: null, fill_price: null,
      closed_at: now.toISOString(), exit_price: null, exit_reason: "UNSCOREABLE",
    };
  }

  const cost = costFor(row.symbol, sig.entry);
  const result = replaySignals(row.symbol, tf, bars, [sig], {
    stopMode: "BAR_CLOSE",
    catastrophicMultiple: 2,
    sameBarPolicy: "WORST",
    ttlBars: ttl,
    spread: cost.spread,
    slippageBps: cost.slippageBps,
  });
  const t: TradeRecord | undefined = result.trades[0];
  if (!t) return null; // no bar at or after the signal yet
  if (t.exitReason === "END_OF_DATA") return null; // still pending or open

  // runBacktest closes a position at its TTL; for unfilled orders it records UNFILLED/INVALID.
  if (t.outcome === "UNFILLED" || t.outcome === "INVALID") {
    // Only final once the TTL has fully elapsed in real time (bars can arrive late).
    const deadline = Date.parse(row.created_at) + (ttl + 1) * timeframeMs(tf);
    if (now.getTime() < deadline) return null;
    return {
      status: "EXPIRED", r_multiple: null, gross_r: null, cost_r: null, filled_at: null, fill_price: null,
      closed_at: new Date(deadline).toISOString(), exit_price: null, exit_reason: t.outcome,
    };
  }

  const round = (x: number) => Math.round(x * 1000) / 1000;
  const status: ScoredStatus = t.outcome === "WON" ? "WON" : t.outcome === "LOST" ? "LOST" : t.netR > 0 ? "WON" : t.netR < 0 ? "LOST" : "EXPIRED";
  return {
    status,
    r_multiple: round(t.netR),
    gross_r: round(t.grossR),
    cost_r: round(t.costR),
    filled_at: t.fillTime ?? null,
    fill_price: t.fillPrice ?? null,
    closed_at: t.exitTime ?? now.toISOString(),
    exit_price: t.exitPrice ?? null,
    exit_reason: t.exitReason ?? t.outcome,
  };
}
