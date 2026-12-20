/**
 * Shared types for the backtest harness. Kept dependency-free so the engine runs in
 * Deno (edge functions, CLI) and in Node >= 22.18 (unit tests).
 */

/** OHLCV bar. Same shape as `Bar` in packages/execution; `t` is the bar's OPEN time (ISO). */
export interface Bar {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export type Side = "LONG" | "SHORT";
export type EntryType = "MARKET" | "LIMIT" | "STOP";

/** A trade plan produced by a strategy at the close of a bar. */
export interface Signal {
  side: Side;
  entryType: EntryType;
  /** Limit/stop trigger price. Ignored for MARKET (fills at the next bar's open). */
  entry: number;
  stop: number;
  takeProfit: number;
  /**
   * First target (TP1), used only by the PARTIAL_BREAKEVEN exit policy: it must lie strictly
   * between the fill and `takeProfit`, otherwise the trade is managed as a single exit.
   */
  takeProfit1?: number;
  /** Bars the setup stays valid, pending or open (live rule: 20). Defaults to config.ttlBars. */
  ttlBars?: number;
  /** Free-form label for the setup (e.g. "RANGE_BOUNDARY_FADE"). */
  setup?: string;
  confidence?: number;
  /** Source id, e.g. a trade_opportunities.id when replaying recorded signals. */
  sourceId?: string;
}

/**
 * What a strategy sees when it is asked for a decision. `bars` ends at the bar that just
 * closed (`bars[bars.length - 1]`): it never contains future bars, so the strategy cannot
 * look ahead. Any order it returns can fill from the NEXT bar onwards.
 */
export interface StrategyContext {
  symbol: string;
  timeframe: string;
  /** Index of the just-closed bar in the full series. */
  index: number;
  bars: readonly Bar[];
}

/** A rule under test. Return null to stay flat. */
export type Strategy = (ctx: StrategyContext) => Signal | null;

/**
 * How the stop is enforced.
 * - BAR_CLOSE: the live rule in resolve-outcomes (stop only on a confirmed close beyond it,
 *   plus a "catastrophic" intrabar stop at `catastrophicMultiple` x risk beyond the stop).
 * - INTRABAR: any touch of the stop exits at the stop (gaps exit at the open). More conservative.
 */
export type StopMode = "BAR_CLOSE" | "INTRABAR";

/**
 * When one bar touches both the take-profit and an intrabar stop level we cannot know which
 * came first. WORST assumes the stop (conservative, the default). BEST assumes the target,
 * which is what resolve-outcomes does today.
 */
export type SameBarPolicy = "WORST" | "BEST";

/**
 * How an open trade is closed.
 * - SINGLE (default): the whole position exits at `takeProfit`, the stop or the time limit.
 * - PARTIAL_BREAKEVEN: when TP1 (`Signal.takeProfit1`) is touched, `fraction` of the position
 *   closes there and the stop on the rest moves to the fill price (breakeven, always enforced
 *   intrabar). The rest exits at `takeProfit`, the breakeven stop or the time limit. Before TP1
 *   the original stop and the same intrabar, gap and same-bar rules apply as for SINGLE.
 */
export type ExitPolicy =
  | { kind: "SINGLE" }
  | { kind: "PARTIAL_BREAKEVEN"; /** Share closed at TP1, in (0, 1). Default 0.5. */ fraction?: number };

export interface BacktestConfig {
  /** Fraction of current equity risked per trade (as `risk_per_trade_pct`). Default 0.01. */
  riskPerTrade: number;
  startingEquity: number;
  stopMode: StopMode;
  /** Intrabar catastrophic stop distance in multiples of initial risk (live: 2.0). */
  catastrophicMultiple: number;
  sameBarPolicy: SameBarPolicy;
  /** Default validity in bars for signals that do not set ttlBars (live: 20). */
  ttlBars: number;
  /** Round-trip spread in PRICE units (e.g. 0.30 for XAUUSD). */
  spread: number;
  /** Slippage per side in basis points of price. */
  slippageBps: number;
  /** Bars handed to the strategy (most recent N). Mirrors the limited history live agents fetch. */
  lookback: number;
  /** Bars to skip at the start before asking the strategy (indicator warm-up). */
  warmupBars: number;
  /** Exit management. Omitted = SINGLE, the scorer used for the published track record. */
  exitPolicy?: ExitPolicy;
}

export const DEFAULT_CONFIG: BacktestConfig = {
  riskPerTrade: 0.01,
  startingEquity: 10_000,
  stopMode: "BAR_CLOSE",
  catastrophicMultiple: 2,
  sameBarPolicy: "WORST",
  ttlBars: 20,
  spread: 0,
  slippageBps: 0,
  lookback: 500,
  warmupBars: 50,
};

export type Outcome = "WON" | "LOST" | "EXPIRED" | "UNFILLED" | "INVALID";

export interface TradeRecord {
  signalIndex: number;
  signalTime: string;
  side: Side;
  entryType: EntryType;
  setup?: string;
  sourceId?: string;
  plannedEntry: number;
  stop: number;
  takeProfit: number;
  outcome: Outcome;
  /** Undefined for UNFILLED / INVALID. */
  fillIndex?: number;
  fillTime?: string;
  fillPrice?: number;
  exitIndex?: number;
  exitTime?: string;
  exitPrice?: number;
  exitReason?: "TAKE_PROFIT" | "STOP_CLOSE" | "STOP_INTRABAR" | "CATASTROPHIC" | "BREAKEVEN" | "TTL" | "END_OF_DATA";
  /**
   * Only with the PARTIAL_BREAKEVEN policy, once TP1 was taken: the share closed at TP1 and where.
   * exitPrice / exitReason then describe the remainder.
   */
  partialExit?: { fraction: number; index: number; time: string; price: number };
  /** R before costs: price move / initial risk per unit. */
  grossR: number;
  /** Costs expressed in R. */
  costR: number;
  /** grossR - costR. */
  netR: number;
  /** Account return of this trade at the risk fraction used. */
  ret: number;
  equityAfter: number;
  barsHeld: number;
}

export interface EquityPoint {
  t: string;
  equity: number;
}

export interface BacktestResult {
  symbol: string;
  timeframe: string;
  config: BacktestConfig;
  from: string;
  to: string;
  bars: number;
  trades: TradeRecord[];
  equity: EquityPoint[];
  /** Bars spent in an open position / total bars evaluated. */
  exposure: number;
}
