/**
 * The four setups the agents describe in their rationales, written as fixed rules so they can be
 * backtested before anyone trusts them (Step 2 of the plan in docs/Gap Analysis.md).
 *
 * Each rule:
 *   - looks only at CLOSED bars (the engine never shows it the bar that is forming);
 *   - places a structural stop (beyond the bar or level that invalidates the idea);
 *   - takes a structural target (the opposite side of the range, the last swing) or a fixed
 *     multiple of risk where there is no structure, never a target stretched to hit a ratio;
 *   - skips any trade whose reward:risk after round-trip costs is below MIN_NET_RR (1.5), the
 *     same floor the live agents use.
 *
 * Parameters are the ones written down before the first run. Do not tune them on the
 * out-of-sample period: that is what the go-live gate is there to catch.
 */
import type { Bar, Side, Signal, Strategy, StrategyContext } from "./types.ts";
import { costFor } from "./live-scoring.ts";

/** Same floor as packages/strategy/signal-discipline.ts (kept local to avoid a cycle). */
export const SETUP_MIN_NET_RR = 1.5;

// ── Indicators over the window the rule is shown (fast, no slicing) ─────────────────────────

/** Exponential moving average; the first `period` values seed with their simple mean. */
export function emaSeries(values: readonly number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  if (values.length < period) return out;
  let s = 0;
  for (let i = 0; i < period; i++) s += values[i];
  let e = s / period;
  out[period - 1] = e;
  const k = 2 / (period + 1);
  for (let i = period; i < values.length; i++) {
    e = values[i] * k + e * (1 - k);
    out[i] = e;
  }
  return out;
}

/** Wilder ATR at the last bar of `bars`. */
export function lastAtr(bars: readonly Bar[], period = 14): number {
  if (bars.length < period + 1) return NaN;
  let a = 0;
  for (let i = 1; i <= period; i++) a += trueRange(bars[i], bars[i - 1]);
  a /= period;
  for (let i = period + 1; i < bars.length; i++) a = (a * (period - 1) + trueRange(bars[i], bars[i - 1])) / period;
  return a;
}

function trueRange(b: Bar, prev: Bar): number {
  return Math.max(b.h - b.l, Math.abs(b.h - prev.c), Math.abs(b.l - prev.c));
}

function maxHigh(bars: readonly Bar[], from: number, to: number): number {
  let m = -Infinity;
  for (let i = Math.max(0, from); i <= to; i++) m = Math.max(m, bars[i].h);
  return m;
}

function minLow(bars: readonly Bar[], from: number, to: number): number {
  let m = Infinity;
  for (let i = Math.max(0, from); i <= to; i++) m = Math.min(m, bars[i].l);
  return m;
}

/** Kaufman efficiency ratio of closes over the last `n` bars: 1 = straight line, 0 = noise. */
export function efficiencyRatio(bars: readonly Bar[], n: number): number {
  const end = bars.length - 1;
  const start = end - n;
  if (start < 0) return NaN;
  let path = 0;
  for (let i = start + 1; i <= end; i++) path += Math.abs(bars[i].c - bars[i - 1].c);
  return path > 0 ? Math.abs(bars[end].c - bars[start].c) / path : 0;
}

export type Trend = "UP" | "DOWN" | "NONE";

/** Trend from the 50/200 EMA stack and the 200 EMA slope over 20 bars. */
export function emaTrend(closes: readonly number[]): { trend: Trend; fast: number; slow: number } {
  const fastS = emaSeries(closes, 50);
  const slowS = emaSeries(closes, 200);
  const n = closes.length - 1;
  const fast = fastS[n];
  const slow = slowS[n];
  const slowBefore = slowS[n - 20];
  const c = closes[n];
  if (![fast, slow, slowBefore].every(Number.isFinite)) return { trend: "NONE", fast, slow };
  if (fast > slow && c > slow && slow > slowBefore) return { trend: "UP", fast, slow };
  if (fast < slow && c < slow && slow < slowBefore) return { trend: "DOWN", fast, slow };
  return { trend: "NONE", fast, slow };
}

/**
 * Build a market order at the next open, or null when the net reward:risk is below the floor.
 * `entry` is the last close (the best estimate of the next open); the engine fills at the real open.
 */
export function bracket(
  symbol: string,
  side: Side,
  entry: number,
  stop: number,
  target: number,
  setup: string,
  minNetRR = SETUP_MIN_NET_RR,
): Signal | null {
  const long = side === "LONG";
  const risk = long ? entry - stop : stop - entry;
  const reward = long ? target - entry : entry - target;
  if (!(risk > 0 && reward > 0)) return null;
  const c = costFor(symbol, entry);
  const cost = c.spread + (entry * c.slippageBps * 2) / 10_000;
  const net = (reward - cost) / (risk + cost);
  if (!(net >= minNetRR)) return null;
  return { side, entryType: "MARKET", entry, stop, takeProfit: target, setup };
}

// ── Setups ─────────────────────────────────────────────────────────────────────────────────

/**
 * TREND_PULLBACK: with the 50/200 EMA trend, a bar dips to the 50 EMA and closes back in the trend
 * direction. Stop beyond the three-bar extreme; target the last swing extreme (40 bars).
 */
export function trendPullback(ctx: StrategyContext): Signal | null {
  const { bars, symbol } = ctx;
  if (bars.length < 230) return null;
  const n = bars.length - 1;
  const b = bars[n];
  const atrV = lastAtr(bars);
  if (!(atrV > 0)) return null;
  const { trend, fast } = emaTrend(bars.map((x) => x.c));
  if (trend === "UP" && b.l <= fast + 0.25 * atrV && b.c > fast && b.c > b.o) {
    const stop = minLow(bars, n - 2, n) - 0.2 * atrV;
    const target = maxHigh(bars, n - 40, n - 1);
    return bracket(symbol, "LONG", b.c, stop, target, "TREND_PULLBACK");
  }
  if (trend === "DOWN" && b.h >= fast - 0.25 * atrV && b.c < fast && b.c < b.o) {
    const stop = maxHigh(bars, n - 2, n) + 0.2 * atrV;
    const target = minLow(bars, n - 40, n - 1);
    return bracket(symbol, "SHORT", b.c, stop, target, "TREND_PULLBACK");
  }
  return null;
}

/**
 * SR_FLIP_RETEST: price closed beyond the 60-bar extreme (set 10+ bars earlier) within the last
 * 10 bars, then retests that level and closes back beyond it. Stop 0.5 ATR through the level;
 * target 2R (a fresh breakout has no structure on the far side to aim at).
 */
export function srFlipRetest(ctx: StrategyContext): Signal | null {
  const { bars, symbol } = ctx;
  if (bars.length < 80) return null;
  const n = bars.length - 1;
  const b = bars[n];
  const atrV = lastAtr(bars);
  if (!(atrV > 0)) return null;
  const res = maxHigh(bars, n - 70, n - 11);
  const sup = minLow(bars, n - 70, n - 11);
  let brokeUp = false;
  let brokeDown = false;
  for (let i = n - 10; i < n; i++) {
    if (bars[i].c > res) brokeUp = true;
    if (bars[i].c < sup) brokeDown = true;
  }
  if (brokeUp && !brokeDown && b.l <= res + 0.3 * atrV && b.c > res && b.c > b.o) {
    const stop = Math.min(res - 0.5 * atrV, b.l - 0.1 * atrV);
    return bracket(symbol, "LONG", b.c, stop, b.c + 2 * (b.c - stop), "SR_FLIP_RETEST");
  }
  if (brokeDown && !brokeUp && b.h >= sup - 0.3 * atrV && b.c < sup && b.c < b.o) {
    const stop = Math.max(sup + 0.5 * atrV, b.h + 0.1 * atrV);
    return bracket(symbol, "SHORT", b.c, stop, b.c - 2 * (stop - b.c), "SR_FLIP_RETEST");
  }
  return null;
}

/**
 * RANGE_FADE: in a sideways market (efficiency ratio < 0.25 over 48 bars, range 3 to 10 ATR),
 * a bar probes the outer 15% of the range and closes back inside against the probe. Stop beyond
 * the range edge or the probe, whichever is further; target the middle of the range.
 */
export function rangeFade(ctx: StrategyContext): Signal | null {
  const { bars, symbol } = ctx;
  if (bars.length < 70) return null;
  const n = bars.length - 1;
  const b = bars[n];
  const atrV = lastAtr(bars);
  if (!(atrV > 0)) return null;
  const er = efficiencyRatio(bars, 48);
  if (!(er < 0.25)) return null;
  const hi = maxHigh(bars, n - 48, n - 1);
  const lo = minLow(bars, n - 48, n - 1);
  const width = hi - lo;
  if (width < 3 * atrV || width > 10 * atrV) return null;
  const mid = (hi + lo) / 2;
  if (b.h >= hi - 0.15 * width && b.c < hi && b.c < b.o && b.c > mid) {
    const stop = Math.max(hi, b.h) + 0.2 * atrV;
    return bracket(symbol, "SHORT", b.c, stop, mid, "RANGE_FADE");
  }
  if (b.l <= lo + 0.15 * width && b.c > lo && b.c > b.o && b.c < mid) {
    const stop = Math.min(lo, b.l) - 0.2 * atrV;
    return bracket(symbol, "LONG", b.c, stop, mid, "RANGE_FADE");
  }
  return null;
}

/**
 * LIQUIDITY_SWEEP: a bar trades through the 30-bar swing extreme (stops above/below it) and closes
 * back inside, in the half of its range away from the sweep. Stop beyond the sweep wick; target
 * the opposite swing extreme.
 */
export function liquiditySweep(ctx: StrategyContext): Signal | null {
  const { bars, symbol } = ctx;
  if (bars.length < 40) return null;
  const n = bars.length - 1;
  const b = bars[n];
  const atrV = lastAtr(bars);
  if (!(atrV > 0)) return null;
  const swingLow = minLow(bars, n - 30, n - 3);
  const swingHigh = maxHigh(bars, n - 30, n - 3);
  const mid = (b.h + b.l) / 2;
  if (b.l < swingLow && b.c > swingLow && b.c > mid && swingLow - b.l >= 0.1 * atrV) {
    return bracket(symbol, "LONG", b.c, b.l - 0.2 * atrV, maxHigh(bars, n - 30, n - 1), "LIQUIDITY_SWEEP");
  }
  if (b.h > swingHigh && b.c < swingHigh && b.c < mid && b.h - swingHigh >= 0.1 * atrV) {
    return bracket(symbol, "SHORT", b.c, b.h + 0.2 * atrV, minLow(bars, n - 30, n - 1), "LIQUIDITY_SWEEP");
  }
  return null;
}

/**
 * DONCHIAN_BREAKOUT: classic trend following for 4h and daily bars. The close breaks the prior
 * 55-bar high (low); stop 2 ATR(20) away, target 3R, and the trade is closed at the next open
 * after `ttlBars` (60) if neither is hit. Parameters are the textbook ones, fixed on 20 Dec 2026 before the
 * first run; do not tune them on the out-of-sample results.
 */
export function donchianBreakout(ctx: StrategyContext, channel = 55, stopAtr = 2, rewardRisk = 3, ttlBars = 60): Signal | null {
  const { bars, symbol } = ctx;
  if (bars.length < channel + 25) return null;
  const n = bars.length - 1;
  const b = bars[n];
  const atrV = lastAtr(bars, 20);
  if (!(atrV > 0)) return null;
  const hi = maxHigh(bars, n - channel, n - 1);
  const lo = minLow(bars, n - channel, n - 1);
  const prev = bars[n - 1];
  // Only the first close beyond the channel, not every bar of an extended move.
  const prevHi = maxHigh(bars, n - 1 - channel, n - 2);
  const prevLo = minLow(bars, n - 1 - channel, n - 2);
  let s: Signal | null = null;
  if (b.c > hi && !(prev.c > prevHi)) s = bracket(symbol, "LONG", b.c, b.c - stopAtr * atrV, b.c + rewardRisk * stopAtr * atrV, "DONCHIAN_BREAKOUT");
  else if (b.c < lo && !(prev.c < prevLo)) s = bracket(symbol, "SHORT", b.c, b.c + stopAtr * atrV, b.c - rewardRisk * stopAtr * atrV, "DONCHIAN_BREAKOUT");
  return s ? { ...s, ttlBars } : null;
}

// ── Pre-registered 27 Dec 2026 (forex majors, 30m and 1h) ──────────────────────────────────
// Written down before any run, after the 23 Dec research showed `trend-pullback` and `range-fade`
// lose on 30m/1h forex mostly to costs. Both rules below differ from those in the ways the
// owner's plan called for: a confirmed, shallower pullback with a cost-aware stop, and range
// reversion only in a quiet, trendless regime where the spread is small next to the ATR.
// Do not change a parameter after reading the results: re-test on fresh data instead.

/** Spread as a fraction of ATR, from the cost table. */
function spreadToAtr(symbol: string, price: number, atrV: number): number {
  return costFor(symbol, price).spread / atrV;
}

/** Wilder ATR(14) at every bar (NaN before it exists). */
function atrSeries(bars: readonly Bar[], period = 14): number[] {
  const out = new Array<number>(bars.length).fill(NaN);
  if (bars.length < period + 1) return out;
  let a = 0;
  for (let i = 1; i <= period; i++) a += trueRange(bars[i], bars[i - 1]);
  a /= period;
  out[period] = a;
  for (let i = period + 1; i < bars.length; i++) {
    a = (a * (period - 1) + trueRange(bars[i], bars[i - 1])) / period;
    out[i] = a;
  }
  return out;
}

/**
 * PULLBACK_CONFIRMED: with the 50/200 EMA trend, price pulls back at least 1 ATR from the 20-bar
 * extreme and touches the 20 EMA within the last 6 bars; the signal bar then closes beyond the
 * previous bar's extreme and on the trend side of the 20 EMA (the confirmation the 23 Dec
 * `trend-pullback` lacked). Stop 0.25 ATR beyond the 6-bar pullback extreme, and at least 1 ATR
 * from entry so the spread stays a small part of the risk. Target 2R. Skipped when the spread is
 * more than 10% of the ATR.
 */
export function pullbackConfirmed(ctx: StrategyContext): Signal | null {
  const { bars, symbol } = ctx;
  if (bars.length < 230) return null;
  const n = bars.length - 1;
  const b = bars[n];
  const prev = bars[n - 1];
  const atrV = lastAtr(bars);
  if (!(atrV > 0) || spreadToAtr(symbol, b.c, atrV) > 0.1) return null;
  const closes = bars.map((x) => x.c);
  const { trend } = emaTrend(closes);
  const ema20 = emaSeries(closes, 20);
  let touched = false;
  for (let i = n - 6; i < n; i++) {
    if (trend === "UP" && bars[i].l <= ema20[i]) touched = true;
    if (trend === "DOWN" && bars[i].h >= ema20[i]) touched = true;
  }
  if (!touched) return null;
  if (trend === "UP") {
    const pullLow = minLow(bars, n - 6, n);
    if (maxHigh(bars, n - 20, n - 1) - pullLow < atrV) return null;
    if (!(b.c > prev.h && b.c > ema20[n] && b.c > b.o)) return null;
    const stop = Math.min(pullLow - 0.25 * atrV, b.c - atrV);
    return bracket(symbol, "LONG", b.c, stop, b.c + 2 * (b.c - stop), "PULLBACK_CONFIRMED");
  }
  if (trend === "DOWN") {
    const pullHigh = maxHigh(bars, n - 6, n);
    if (pullHigh - minLow(bars, n - 20, n - 1) < atrV) return null;
    if (!(b.c < prev.l && b.c < ema20[n] && b.c < b.o)) return null;
    const stop = Math.max(pullHigh + 0.25 * atrV, b.c + atrV);
    return bracket(symbol, "SHORT", b.c, stop, b.c - 2 * (stop - b.c), "PULLBACK_CONFIRMED");
  }
  return null;
}

/**
 * QUIET_REVERSION: only in a quiet, trendless regime (efficiency ratio < 0.2 over 48 bars and the
 * current ATR in the lowest third of the last 200 bars' ATRs), with the spread at most 10% of
 * the ATR. The previous bar closed outside the 48-bar mean +/- 2 standard deviations of closes
 * and the signal bar closes back inside, against it. Stop 0.25 ATR beyond the 3-bar extreme;
 * target the 48-bar mean (bracket skips it below 1.5 net R:R).
 */
export function quietReversion(ctx: StrategyContext): Signal | null {
  const { bars, symbol } = ctx;
  if (bars.length < 220) return null;
  const n = bars.length - 1;
  const b = bars[n];
  const prev = bars[n - 1];
  const atrs = atrSeries(bars);
  const atrV = atrs[n];
  if (!(atrV > 0) || spreadToAtr(symbol, b.c, atrV) > 0.1) return null;
  if (!(efficiencyRatio(bars, 48) < 0.2)) return null;
  const window = atrs.slice(n - 199, n + 1).filter(Number.isFinite).sort((x, y) => x - y);
  if (window.length < 150 || atrV > window[Math.floor(window.length / 3)]) return null;
  let sum = 0, sq = 0;
  for (let i = n - 48; i < n; i++) { sum += bars[i].c; sq += bars[i].c ** 2; }
  const mean = sum / 48;
  const sd = Math.sqrt(Math.max(0, sq / 48 - mean ** 2));
  if (!(sd > 0)) return null;
  const upper = mean + 2 * sd, lower = mean - 2 * sd;
  if (prev.c > upper && b.c < upper && b.c < b.o) {
    const stop = maxHigh(bars, n - 2, n) + 0.25 * atrV;
    return bracket(symbol, "SHORT", b.c, stop, mean, "QUIET_REVERSION");
  }
  if (prev.c < lower && b.c > lower && b.c > b.o) {
    const stop = minLow(bars, n - 2, n) - 0.25 * atrV;
    return bracket(symbol, "LONG", b.c, stop, mean, "QUIET_REVERSION");
  }
  return null;
}

/** Only take signals in the direction of the 50/200 EMA trend (a variant tested alongside each setup). */
export function withTrend(rule: Strategy): Strategy {
  return (ctx) => {
    const s = rule(ctx);
    if (!s) return null;
    const { trend } = emaTrend(ctx.bars.map((x) => x.c));
    if (trend === "UP" && s.side === "LONG") return s;
    if (trend === "DOWN" && s.side === "SHORT") return s;
    return null;
  };
}

/** The setups the research run tests, by name. */
export const SETUPS: Record<string, Strategy> = {
  "trend-pullback": trendPullback,
  "sr-flip-retest": srFlipRetest,
  "sr-flip-retest+trend": withTrend(srFlipRetest),
  "range-fade": rangeFade,
  "liquidity-sweep": liquiditySweep,
  "liquidity-sweep+trend": withTrend(liquiditySweep),
  "donchian-breakout": (ctx) => donchianBreakout(ctx),
  "donchian-breakout+trend": withTrend((ctx) => donchianBreakout(ctx)),
  "pullback-confirmed": pullbackConfirmed,
  "quiet-reversion": quietReversion,
};
