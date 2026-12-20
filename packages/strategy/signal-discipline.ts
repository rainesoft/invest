/**
 * Signal discipline: deterministic checks every published signal must pass, whatever the LLM said.
 *
 * Added after the 18 Dec 2026 review (docs/Gap Analysis.md). One trading day of scored signals
 * showed four mechanical causes of losses:
 *   - targets pushed out to 1.55R when structure did not support them, and no costs in the R:R;
 *   - shorts into an intraday rally (the daily trend was the only trend check);
 *   - indicators read from the bar still forming;
 *   - limit orders on the wrong side of the market and the same idea re-issued every hour.
 *
 * Everything here is pure except fetchRecentSameSideSignals, so it is unit tested.
 */
import { costFor } from "../backtest/live-scoring.ts";

export type Side = "LONG" | "SHORT";

/** Minimum reward to risk to Target 2 after round-trip spread and slippage. */
export const MIN_NET_RR = 1.5;

/** Hours a symbol and side stays closed after a scored loss. */
export const LOSS_COOLDOWN_HOURS = 24;

/** Within this fraction of the price an order is a market order. */
export const MARKET_TOLERANCE = 0.0002;

// ----------------------------------------------------------------------------------------------
// Closed bars
// ----------------------------------------------------------------------------------------------

/**
 * Drop the bar still forming at `now` (open time + bar length in the future). Indicators, patterns
 * and sweeps must be read from closed bars; the forming bar's close is only the live price.
 */
export function closedBars<T extends { t: string }>(bars: T[], barMs: number, now: Date = new Date()): T[] {
  if (bars.length === 0) return bars;
  const last = bars[bars.length - 1];
  return Date.parse(last.t) + barMs > now.getTime() ? bars.slice(0, -1) : bars;
}

// ----------------------------------------------------------------------------------------------
// Trend agreement
// ----------------------------------------------------------------------------------------------

/**
 * Trade only with both trends: the daily trend (BULLISH/BEARISH/CHOP) and the signal timeframe's
 * trend alignment (BULLISH_TREND, BEARISH_PULLBACK, ...). The intraday trend must be an active
 * *_TREND in the trade's direction: a BEARISH_PULLBACK is price rising against the structure, and
 * selling it was the 18 Dec loss. Returns a rejection reason, or null when the trends agree.
 */
export function trendDisagreement(side: Side, dailyTrend: string | null | undefined, intradayAlignment: string | null | undefined): string | null {
  const want = side === "LONG" ? "BULLISH" : "BEARISH";
  const daily = String(dailyTrend ?? "CHOP").toUpperCase();
  const intraday = String(intradayAlignment ?? "CHOP").toUpperCase();
  if (daily !== want) return `daily trend is ${daily}, not ${want}`;
  if (intraday !== `${want}_TREND`) return `intraday trend is ${intraday}, not ${want}_TREND`;
  return null;
}

// ----------------------------------------------------------------------------------------------
// Order type
// ----------------------------------------------------------------------------------------------

export type OrderType = "BUY MARKET" | "SELL MARKET" | "BUY LIMIT" | "SELL LIMIT" | "BUY STOP" | "SELL STOP";

/**
 * The only order type a broker accepts for this entry. A buy below the market is a BUY LIMIT, above
 * it a BUY STOP; a sell above the market is a SELL LIMIT, below it a SELL STOP. Within
 * MARKET_TOLERANCE it is a market order. Labelling by strategy put SELL LIMITs below the price.
 */
export function orderTypeFor(side: Side, entry: number, marketPrice: number, tolerance = MARKET_TOLERANCE): OrderType {
  const buy = side === "LONG";
  if (Math.abs(entry - marketPrice) <= marketPrice * tolerance) return buy ? "BUY MARKET" : "SELL MARKET";
  if (buy) return entry < marketPrice ? "BUY LIMIT" : "BUY STOP";
  return entry > marketPrice ? "SELL LIMIT" : "SELL STOP";
}

// ----------------------------------------------------------------------------------------------
// Net reward to risk
// ----------------------------------------------------------------------------------------------

export interface NetRr {
  gross: number;
  net: number;
  costR: number;
}

/**
 * Reward to risk after costs: the round-trip cost (spread plus slippage on both fills, from the
 * scorer's SYMBOL_COSTS) is subtracted from the reward and added to the risk. This is what the
 * scorer will book, so a plan that fails here cannot score its stated R:R.
 */
export function netRewardRisk(symbol: string, side: Side, entry: number, stop: number, target: number): NetRr {
  const risk = side === "LONG" ? entry - stop : stop - entry;
  const reward = side === "LONG" ? target - entry : entry - target;
  if (!(risk > 0) || !(reward > 0)) return { gross: 0, net: 0, costR: 0 };
  const c = costFor(symbol, entry);
  const cost = c.spread + (entry * c.slippageBps * 2) / 10_000;
  return {
    gross: round(reward / risk),
    net: round((reward - cost) / (risk + cost)),
    costR: round(cost / risk),
  };
}

// ----------------------------------------------------------------------------------------------
// One idea per symbol and side, cooldown after a loss
// ----------------------------------------------------------------------------------------------

export interface RecentSignal {
  created_at: string;
  status: string | null;
  scored_at: string | null;
  r_multiple: number | null;
  closed_at: string | null;
}

/**
 * Block a new signal when an earlier one for the same symbol and side is still live (published and
 * not yet scored), or when one closed at a loss within LOSS_COOLDOWN_HOURS. Returns a reason or null.
 */
export function repeatBlock(recent: RecentSignal[], now: Date = new Date(), cooldownHours = LOSS_COOLDOWN_HOURS): string | null {
  const live = recent.find((r) => r.scored_at == null && r.status !== "REJECTED");
  if (live) return `an earlier signal from ${live.created_at} for this symbol and side is still live`;
  const cutoff = now.getTime() - cooldownHours * 3_600_000;
  const loss = recent.find((r) => r.r_multiple != null && Number(r.r_multiple) < 0 && Date.parse(r.closed_at ?? r.scored_at ?? r.created_at) >= cutoff);
  if (loss) return `the last signal for this symbol and side lost ${Number(loss.r_multiple).toFixed(2)}R within ${cooldownHours}h`;
  return null;
}

/** Published or shadowed signals for one symbol and side from the last 3 days, newest first. */
export async function fetchRecentSameSideSignals(
  supabase: any,
  q: { source: string; symbol: string; side: Side },
): Promise<RecentSignal[]> {
  const since = new Date(Date.now() - 3 * 86_400_000).toISOString();
  const { data, error } = await supabase
    .from("trade_opportunities")
    .select("created_at, status, scored_at, r_multiple, closed_at")
    .eq("source", q.source).eq("symbol", q.symbol).eq("side", q.side)
    .or("published_at.not.is.null,edge_shadow.eq.true")
    .gte("created_at", since)
    .order("created_at", { ascending: false })
    .limit(10);
  if (error) throw new Error(error.message);
  return (data ?? []) as RecentSignal[];
}

const round = (x: number) => Math.round(x * 100) / 100;
