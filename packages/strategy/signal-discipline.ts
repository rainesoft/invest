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
/**
 * Statuses of a signal whose order can still fill or is open. EXPIRED, LOST, WON and REJECTED rows
 * are over even while resolve-outcomes has not scored them yet (for example over a weekend).
 */
export const LIVE_STATUSES = ["APPROVED", "PENDING_APPROVAL", "ACTIVE"] as const;

export function isLiveSignal(r: { status: string | null; scored_at: string | null }): boolean {
  return r.scored_at == null && (LIVE_STATUSES as readonly string[]).includes(String(r.status));
}

export function repeatBlock(recent: RecentSignal[], now: Date = new Date(), cooldownHours = LOSS_COOLDOWN_HOURS): string | null {
  const live = recent.find(isLiveSignal);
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

// ----------------------------------------------------------------------------------------------
// Structural entry (honest levels)
// ----------------------------------------------------------------------------------------------

/**
 * A limit entry taken from the model's own structural level, or null for "stay at the market".
 * The level must be on the passive side of the price (below it for a long, above it for a short),
 * between the price and the stop, and within `reach` (one ATR). R:R is then checked on this entry;
 * an entry is never solved backwards from the stop and target to reach the R:R floor.
 */
export function structuralLimitEntry(
  side: Side,
  price: number,
  stop: number,
  level: number | null | undefined,
  reach: number,
): number | null {
  const l = Number(level);
  if (!Number.isFinite(l) || l <= 0 || !Number.isFinite(price) || !Number.isFinite(stop)) return null;
  const passive = side === "LONG" ? l < price && l > stop : l > price && l < stop;
  return passive && Math.abs(price - l) <= reach ? l : null;
}

/** Swing entries may rest up to this many daily ATRs from the price (20-day horizon). */
export const SWING_ENTRY_REACH_ATR = 2;
/** A lower-timeframe order block or FVG refines the cited level only when this close to it. */
export const SWING_LTF_REFINE_ATR = 0.5;
/** A model entry this close to the price is a market entry. */
const AT_MARKET_ATR = 0.1;

/** First price in a rationale string that sits within 10% of the current price (e.g. "61.8% retracement at $1.0717"). */
export function citedLevel(text: unknown, price: number): number | null {
  if (typeof text !== "string" || !(price > 0)) return null;
  for (const m of text.replace(/,(?=\d{3})/g, "").matchAll(/\$?(\d+(?:\.\d+)?)(?!\s*%)/g)) {
    const v = Number(m[1]);
    if (v > 0 && Math.abs(v - price) / price <= 0.1) return v;
  }
  return null;
}

export type SwingEntry =
  | { kind: "MARKET"; entry: number; note: string }
  | { kind: "LIMIT"; entry: number; note: string }
  | { kind: "REJECT"; reason: string };

/**
 * Swing entry from the structure the model cites (24 Dec 2026 finding: entries replaced the cited
 * level while the stop stayed beyond it, so R:R collapsed; GBPJPY 206.8 against a 208.1-208.6
 * zone, R:R 0.47). Order of preference:
 *  1. the model's suggested entry, when it is a passive limit (below the price for a long, above
 *     for a short), between the price and the stop, within SWING_ENTRY_REACH_ATR daily ATRs;
 *  2. if the model gave a market entry, a level parsed from its fib_entry_level text, on the same
 *     terms;
 *  3. otherwise the market.
 * A lower-timeframe order block or FVG refines the chosen limit only when it is on the passive side
 * and within SWING_LTF_REFINE_ATR of it; it never replaces the cited level. A model limit that is
 * on the wrong side, beyond the stop or out of reach is rejected rather than silently turned into a
 * market order. R:R is checked afterwards; nothing here moves the stop or the targets.
 */
export function swingStructuralEntry(o: {
  side: Side;
  price: number;
  stop: number;
  dailyAtr: number;
  modelEntry?: number | null;
  fibEntryText?: unknown;
  ltfLevels?: Array<number | null | undefined>;
}): SwingEntry {
  const { side, price, stop } = o;
  const atr = o.dailyAtr > 0 ? o.dailyAtr : price * 0.01;
  const reach = SWING_ENTRY_REACH_ATR * atr;
  const fmt = (x: number) => Number(x.toFixed(5));
  const passive = (l: number) => (side === "LONG" ? l < price && l > stop : l > price && l < stop);
  const refine = (l: number): { entry: number; note: string } => {
    let best: number | null = null;
    for (const raw of o.ltfLevels ?? []) {
      const v = Number(raw);
      if (!Number.isFinite(v) || !passive(v) || Math.abs(v - l) > SWING_LTF_REFINE_ATR * atr) continue;
      if (best === null || Math.abs(v - l) < Math.abs(best - l)) best = v;
    }
    return best === null ? { entry: fmt(l), note: "" } : { entry: fmt(best), note: ` refined to the LTF level ${fmt(best)}` };
  };
  const atrAway = (l: number) => (Math.abs(l - price) / atr).toFixed(2);

  const model = Number(o.modelEntry);
  const modelGiven = Number.isFinite(model) && model > 0;
  if (modelGiven && Math.abs(model - price) > AT_MARKET_ATR * atr) {
    if (!passive(model)) {
      return { kind: "REJECT", reason: `Cited entry ${model} is not a ${side === "LONG" ? "buy" : "sell"} limit between the price ${price} and the stop ${stop}.` };
    }
    if (Math.abs(model - price) > reach) {
      return { kind: "REJECT", reason: `Cited entry ${model} is ${atrAway(model)} daily ATRs from the price ${price} (limit ${SWING_ENTRY_REACH_ATR}); too far to rest an order.` };
    }
    const r = refine(model);
    return { kind: "LIMIT", entry: r.entry, note: `limit at the cited level ${model} (${atrAway(model)} ATR away)${r.note}` };
  }

  const fib = citedLevel(o.fibEntryText, price);
  if (fib !== null && passive(fib) && Math.abs(fib - price) <= reach && Math.abs(fib - price) > AT_MARKET_ATR * atr) {
    const r = refine(fib);
    return { kind: "LIMIT", entry: r.entry, note: `limit at the cited Fibonacci level ${fib} (${atrAway(fib)} ATR away)${r.note}` };
  }
  return { kind: "MARKET", entry: fmt(price), note: "market entry (no passive cited level within reach)" };
}

// ----------------------------------------------------------------------------------------------
// Concentration: one live idea per symbol and per correlated group and side
// ----------------------------------------------------------------------------------------------

/**
 * Symbols that move together. Two same-side signals in one group are one bet sized twice
 * (on 18 Dec, gold and silver shorts were issued together five times). BTC is not in a USD basket
 * (gap C1): crypto is its own group.
 */
export const CORRELATION_GROUPS: Record<string, readonly string[]> = {
  PRECIOUS_METALS: ["XAUUSD", "XAGUSD"],
  CRUDE_OIL: ["UKOIL", "USOIL"],
  US_INDICES: ["US30", "NAS100", "SPX500", "US500", "USTEC"],
  EU_INDICES: ["GER30", "GER40", "DE40", "UK100"],
  CRYPTO: ["BTCUSD", "ETHUSD", "SOLUSD", "BNBUSD"],
};

export function correlationGroupOf(symbol: string): string | null {
  for (const [group, members] of Object.entries(CORRELATION_GROUPS)) {
    if (members.includes(symbol)) return group;
  }
  return null;
}

/** The symbols to check for a candidate: itself plus its correlated group. */
export function concentrationSymbols(symbol: string): string[] {
  const group = correlationGroupOf(symbol);
  return group ? [...CORRELATION_GROUPS[group]] : [symbol];
}

export interface LiveSignal {
  symbol: string;
  side: string;
  source?: string | null;
  status: string | null;
  scored_at: string | null;
  created_at: string;
  /** True for shadow rows (stored and scored, never shown to subscribers). */
  edge_shadow?: boolean | null;
}

/**
 * Whether an existing row may block a new candidate. A shadow row is never shown or traded, so it
 * blocks only candidates from its own source (one open signal per symbol, as in the backtest, and
 * no stacked shadow rows skewing that source's record). It never blocks another agent's signal.
 */
export function blocksCandidate(row: { edge_shadow?: boolean | null; source?: string | null }, candidateSource?: string | null): boolean {
  if (row.edge_shadow !== true) return true;
  return candidateSource != null && row.source === candidateSource;
}

/**
 * Block a candidate when any live signal (from any agent) is open on the same symbol, either side,
 * or on a correlated symbol in the same direction. Returns a reason or null. Shadow rows count only
 * against a candidate from the same source (blocksCandidate).
 */
export function concentrationBlock(candidate: { symbol: string; side: Side; source?: string | null }, live: LiveSignal[]): string | null {
  const open = live.filter(isLiveSignal).filter((r) => blocksCandidate(r, candidate.source));
  const same = open.find((r) => r.symbol === candidate.symbol);
  if (same) return `a ${same.side} signal on ${same.symbol} from ${same.created_at}${same.source ? ` (${same.source})` : ""} is still live`;
  const group = correlationGroupOf(candidate.symbol);
  if (!group) return null;
  const correlated = open.find((r) => r.side === candidate.side && correlationGroupOf(r.symbol) === group);
  if (correlated) {
    return `a ${correlated.side} signal on correlated ${correlated.symbol} (${group}) from ${correlated.created_at} is still live`;
  }
  return null;
}

/** Live published or shadowed signals from any agent on the given symbols in the last 3 days. */
export async function fetchLiveSignals(supabase: any, symbols: string[]): Promise<LiveSignal[]> {
  const since = new Date(Date.now() - 3 * 86_400_000).toISOString();
  const { data, error } = await supabase
    .from("trade_opportunities")
    .select("symbol, side, source, status, scored_at, created_at, edge_shadow")
    .in("symbol", symbols)
    .in("status", [...LIVE_STATUSES])
    .is("scored_at", null)
    .or("published_at.not.is.null,edge_shadow.eq.true")
    .gte("created_at", since)
    .order("created_at", { ascending: false })
    .limit(20);
  if (error) throw new Error(error.message);
  return (data ?? []) as LiveSignal[];
}

const round = (x: number) => Math.round(x * 100) / 100;
