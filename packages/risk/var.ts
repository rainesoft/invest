/**
 * Statistical risk measures for the PAMM risk model.
 *
 * Conventions used throughout this file:
 * - Inputs are RETURNS (fractions, e.g. -0.012 = -1.2%) or R-MULTIPLES (profit / initial risk).
 * - VaR and CVaR are reported as POSITIVE LOSS numbers. A 95% VaR of 0.03 means
 *   "on 95% of periods the loss is no worse than 3%; on the worst 5% it is worse".
 * - CVaR (Expected Shortfall) is the average loss in that worst tail, so CVaR >= VaR.
 * - Everything is pure and deterministic. Monte Carlo takes a seed so results are reproducible.
 *
 * Runs unchanged in Deno (edge functions) and Node >= 22.18 (tests).
 */

// ---------------------------------------------------------------------------
// Basic statistics
// ---------------------------------------------------------------------------

export function mean(values: number[]): number {
  if (values.length === 0) return NaN;
  let s = 0;
  for (const v of values) s += v;
  return s / values.length;
}

/** Sample standard deviation (n - 1). */
export function stdDev(values: number[]): number {
  if (values.length < 2) return NaN;
  const m = mean(values);
  let s = 0;
  for (const v of values) s += (v - m) ** 2;
  return Math.sqrt(s / (values.length - 1));
}

/** Sample skewness (adjusted Fisher-Pearson). */
export function skewness(values: number[]): number {
  const n = values.length;
  if (n < 3) return NaN;
  const m = mean(values);
  const sd = stdDev(values);
  if (!(sd > 0)) return 0;
  let s = 0;
  for (const v of values) s += ((v - m) / sd) ** 3;
  return (n / ((n - 1) * (n - 2))) * s;
}

/** Sample excess kurtosis (0 for a normal distribution). */
export function excessKurtosis(values: number[]): number {
  const n = values.length;
  if (n < 4) return NaN;
  const m = mean(values);
  const sd = stdDev(values);
  if (!(sd > 0)) return 0;
  let s = 0;
  for (const v of values) s += ((v - m) / sd) ** 4;
  const a = (n * (n + 1)) / ((n - 1) * (n - 2) * (n - 3));
  const b = (3 * (n - 1) ** 2) / ((n - 2) * (n - 3));
  return a * s - b;
}

/** Linear-interpolated quantile of an UNSORTED array, p in [0, 1]. */
export function quantile(values: number[], p: number): number {
  if (values.length === 0) return NaN;
  const sorted = values.slice().sort((a, b) => a - b);
  return quantileSorted(sorted, p);
}

function quantileSorted(sorted: number[], p: number): number {
  if (sorted.length === 1) return sorted[0];
  const pos = Math.min(Math.max(p, 0), 1) * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/**
 * Inverse of the standard normal CDF (Acklam's rational approximation,
 * relative error < 1.2e-9). invNormCdf(0.95) ≈ 1.6449.
 */
export function invNormCdf(p: number): number {
  if (!(p > 0 && p < 1)) throw new RangeError(`p must be in (0, 1), got ${p}`);
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const pLow = 0.02425;
  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > 1 - pLow) {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  const q = p - 0.5;
  const r = q * q;
  return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

/** Standard normal density. */
export function normPdf(x: number): number {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

// ---------------------------------------------------------------------------
// Value at Risk and Conditional VaR (Expected Shortfall)
// ---------------------------------------------------------------------------

function assertConfidence(confidence: number) {
  if (!(confidence > 0.5 && confidence < 1)) {
    throw new RangeError(`confidence must be in (0.5, 1), e.g. 0.95 or 0.99; got ${confidence}`);
  }
}

/**
 * Historical VaR: the loss at the (1 - confidence) quantile of observed returns.
 * Makes no distribution assumption, so fat tails in the data are kept.
 */
export function historicalVaR(returns: number[], confidence = 0.95): number {
  assertConfidence(confidence);
  if (returns.length === 0) return NaN;
  return Math.max(0, -quantile(returns, 1 - confidence));
}

/**
 * Historical CVaR: average loss of the returns at or beyond the VaR quantile.
 */
export function historicalCVaR(returns: number[], confidence = 0.95): number {
  assertConfidence(confidence);
  if (returns.length === 0) return NaN;
  const sorted = returns.slice().sort((a, b) => a - b);
  const cutoff = quantileSorted(sorted, 1 - confidence);
  const tail = sorted.filter((r) => r <= cutoff);
  return Math.max(0, -mean(tail));
}

/**
 * Parametric (Gaussian) VaR: assumes normally distributed returns.
 * Understates risk when returns are fat-tailed; compare with historicalVaR
 * or use cornishFisherVaR.
 */
export function parametricVaR(returns: number[], confidence = 0.95): number {
  assertConfidence(confidence);
  const m = mean(returns);
  const sd = stdDev(returns);
  if (!Number.isFinite(sd)) return NaN;
  return Math.max(0, -(m - invNormCdf(confidence) * sd));
}

/** Parametric (Gaussian) CVaR: m - sd * pdf(z) / (1 - confidence), as a loss. */
export function parametricCVaR(returns: number[], confidence = 0.95): number {
  assertConfidence(confidence);
  const m = mean(returns);
  const sd = stdDev(returns);
  if (!Number.isFinite(sd)) return NaN;
  const z = invNormCdf(confidence);
  return Math.max(0, -(m - (sd * normPdf(z)) / (1 - confidence)));
}

/**
 * Cornish-Fisher VaR: Gaussian VaR adjusted for the sample's skewness and
 * excess kurtosis. A middle ground when history is short but clearly non-normal.
 * The expansion is only reliable for moderate skew and kurtosis (roughly |skew| < 1.5 and
 * excess kurtosis < 15); beyond that it can even shrink VaR, so prefer historicalVaR.
 */
export function cornishFisherVaR(returns: number[], confidence = 0.95): number {
  assertConfidence(confidence);
  const m = mean(returns);
  const sd = stdDev(returns);
  if (!Number.isFinite(sd)) return NaN;
  const s = skewness(returns) || 0;
  const k = excessKurtosis(returns) || 0;
  const z = -invNormCdf(confidence); // left tail
  const zcf = z + ((z * z - 1) * s) / 6 + ((z ** 3 - 3 * z) * k) / 24 - ((2 * z ** 3 - 5 * z) * s * s) / 36;
  return Math.max(0, -(m + zcf * sd));
}

/** Scale a one-period VaR to `periods` periods (square-root-of-time; i.i.d. assumption). */
export function scaleVaR(oneperiodVaR: number, periods: number): number {
  return oneperiodVaR * Math.sqrt(Math.max(periods, 0));
}

export interface VaRReport {
  confidence: number;
  observations: number;
  historicalVaR: number;
  historicalCVaR: number;
  parametricVaR: number;
  parametricCVaR: number;
  cornishFisherVaR: number;
  mean: number;
  stdDev: number;
  skewness: number;
  excessKurtosis: number;
}

/** All VaR/CVaR flavours for one return series in one call. */
export function varReport(returns: number[], confidence = 0.95): VaRReport {
  return {
    confidence,
    observations: returns.length,
    historicalVaR: historicalVaR(returns, confidence),
    historicalCVaR: historicalCVaR(returns, confidence),
    parametricVaR: parametricVaR(returns, confidence),
    parametricCVaR: parametricCVaR(returns, confidence),
    cornishFisherVaR: cornishFisherVaR(returns, confidence),
    mean: mean(returns),
    stdDev: stdDev(returns),
    skewness: skewness(returns),
    excessKurtosis: excessKurtosis(returns),
  };
}

// ---------------------------------------------------------------------------
// Return series helpers
// ---------------------------------------------------------------------------

/**
 * Convert closed-trade R-multiples to account returns at a fixed fraction of equity risked
 * per trade. With riskPerTrade = 0.01, a +2R trade is a +2% return and a -1R trade -1%.
 */
export function rMultiplesToReturns(rMultiples: number[], riskPerTrade: number): number[] {
  return rMultiples.map((r) => r * riskPerTrade);
}

/** Simple returns from an equity curve. */
export function equityToReturns(equity: number[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < equity.length; i++) {
    if (equity[i - 1] !== 0) out.push(equity[i] / equity[i - 1] - 1);
  }
  return out;
}

/** Maximum peak-to-trough drawdown of an equity curve, as a positive fraction. */
export function maxDrawdown(equity: number[]): number {
  let peak = -Infinity;
  let worst = 0;
  for (const e of equity) {
    if (e > peak) peak = e;
    if (peak > 0) worst = Math.max(worst, (peak - e) / peak);
  }
  return worst;
}

/**
 * Group timestamped returns into calendar-day returns (UTC), compounding within a day.
 * Daily VaR is what the `max_daily_drawdown_pct` breaker should be compared against.
 */
export function dailyReturns(points: { at: string | Date; ret: number }[]): number[] {
  const byDay = new Map<string, number>();
  for (const p of points) {
    const day = new Date(p.at).toISOString().slice(0, 10);
    byDay.set(day, (1 + (byDay.get(day) ?? 0)) * (1 + p.ret) - 1);
  }
  return [...byDay.keys()].sort().map((d) => byDay.get(d) as number);
}

// ---------------------------------------------------------------------------
// Monte Carlo
// ---------------------------------------------------------------------------

/** Small, fast, seedable PRNG (mulberry32). Returns floats in [0, 1). */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface MonteCarloOptions {
  /** Number of simulated paths. Default 10,000. */
  simulations?: number;
  /** Trades per simulated path (e.g. expected trades in the next quarter). Default = sample size. */
  horizonTrades?: number;
  /** Fraction of equity risked per trade (as in `risk_per_trade_pct`). Default 0.01. */
  riskPerTrade?: number;
  /** Drawdown level treated as "ruin" (as in `max_drawdown_pct`). Default 0.15. */
  drawdownLimit?: number;
  /** Daily loss limit (as in `max_daily_drawdown_pct`); needs tradesPerDay. Optional. */
  dailyLossLimit?: number;
  /** Average trades per day, used to group simulated trades into days. Default 1. */
  tradesPerDay?: number;
  /**
   * Block length for a block bootstrap. 1 = classic i.i.d. resampling. Values > 1 keep
   * runs of consecutive trades together, preserving losing streaks / regime clustering.
   */
  blockLength?: number;
  confidence?: number;
  seed?: number;
}

export interface MonteCarloResult {
  simulations: number;
  horizonTrades: number;
  riskPerTrade: number;
  confidence: number;
  /** P(peak-to-trough drawdown reaches drawdownLimit at any point on the path). */
  probDrawdownBreach: number;
  /** P(any simulated day loses more than dailyLossLimit). NaN when not requested. */
  probDailyBreach: number;
  /** P(ending equity below starting equity). */
  probLoss: number;
  /** Distribution of max drawdown across paths. */
  drawdown: { median: number; p95: number; p99: number; worst: number };
  /** Distribution of total return over the horizon. */
  totalReturn: { p5: number; median: number; p95: number; mean: number };
  /** VaR / CVaR of the TOTAL horizon return, from the simulated distribution (positive = loss). */
  horizonVaR: number;
  horizonCVaR: number;
  /** Longest losing streak: median and 95th percentile across paths. */
  losingStreak: { median: number; p95: number };
}

/**
 * Bootstrap Monte Carlo over a sample of trade R-multiples.
 *
 * Each path draws `horizonTrades` trades with replacement from the sample (in blocks when
 * blockLength > 1), compounds equity at `riskPerTrade` of CURRENT equity per trade, and records
 * drawdown, daily losses, streaks and the final return. This answers questions the per-trade
 * stats cannot, such as: "at 2% risk per trade, how likely is this strategy to hit the 15%
 * all-time drawdown breaker within the next 200 trades?"
 *
 * The sample is the strategy's own history (backtest or live), so results are only as good as
 * that sample. Prefer out-of-sample trades, and at least ~100 of them.
 */
export function monteCarloTrades(rMultiples: number[], options: MonteCarloOptions = {}): MonteCarloResult {
  if (rMultiples.length === 0) throw new RangeError("monteCarloTrades needs at least one trade");
  const simulations = options.simulations ?? 10_000;
  const horizon = options.horizonTrades ?? rMultiples.length;
  const risk = options.riskPerTrade ?? 0.01;
  const ddLimit = options.drawdownLimit ?? 0.15;
  const dailyLimit = options.dailyLossLimit;
  const perDay = Math.max(1, Math.round(options.tradesPerDay ?? 1));
  const block = Math.max(1, Math.floor(options.blockLength ?? 1));
  const confidence = options.confidence ?? 0.95;
  assertConfidence(confidence);
  const rand = seededRandom(options.seed ?? 42);
  const n = rMultiples.length;

  const maxDDs = new Float64Array(simulations);
  const finals = new Float64Array(simulations);
  const streaks = new Float64Array(simulations);
  let ddBreaches = 0;
  let dailyBreaches = 0;
  let losses = 0;

  for (let s = 0; s < simulations; s++) {
    let equity = 1;
    let peak = 1;
    let maxDD = 0;
    let dayStart = 1;
    let dailyBreached = false;
    let streak = 0;
    let worstStreak = 0;
    let t = 0;
    while (t < horizon) {
      const start = Math.floor(rand() * n);
      for (let j = 0; j < block && t < horizon; j++, t++) {
        const r = rMultiples[(start + j) % n];
        equity *= 1 + r * risk;
        if (equity < 0) equity = 0;
        if (equity > peak) peak = equity;
        const dd = peak > 0 ? (peak - equity) / peak : 1;
        if (dd > maxDD) maxDD = dd;
        if (r < 0) {
          streak++;
          if (streak > worstStreak) worstStreak = streak;
        } else {
          streak = 0;
        }
        if (dailyLimit !== undefined) {
          if (dayStart > 0 && (dayStart - equity) / dayStart >= dailyLimit) dailyBreached = true;
          if ((t + 1) % perDay === 0) dayStart = equity;
        }
      }
    }
    maxDDs[s] = maxDD;
    finals[s] = equity - 1;
    streaks[s] = worstStreak;
    if (maxDD >= ddLimit) ddBreaches++;
    if (dailyBreached) dailyBreaches++;
    if (equity < 1) losses++;
  }

  const dd = Array.from(maxDDs).sort((a, b) => a - b);
  const fin = Array.from(finals).sort((a, b) => a - b);
  const st = Array.from(streaks).sort((a, b) => a - b);
  const cutoff = quantileSorted(fin, 1 - confidence);
  const tail = fin.filter((x) => x <= cutoff);

  return {
    simulations,
    horizonTrades: horizon,
    riskPerTrade: risk,
    confidence,
    probDrawdownBreach: ddBreaches / simulations,
    probDailyBreach: dailyLimit === undefined ? NaN : dailyBreaches / simulations,
    probLoss: losses / simulations,
    drawdown: {
      median: quantileSorted(dd, 0.5),
      p95: quantileSorted(dd, 0.95),
      p99: quantileSorted(dd, 0.99),
      worst: dd[dd.length - 1],
    },
    totalReturn: {
      p5: quantileSorted(fin, 0.05),
      median: quantileSorted(fin, 0.5),
      p95: quantileSorted(fin, 0.95),
      mean: mean(fin),
    },
    horizonVaR: Math.max(0, -cutoff),
    horizonCVaR: Math.max(0, -mean(tail)),
    losingStreak: { median: quantileSorted(st, 0.5), p95: quantileSorted(st, 0.95) },
  };
}

/**
 * Largest risk-per-trade (searching a grid) whose Monte Carlo probability of breaching
 * `drawdownLimit` within `horizonTrades` stays at or below `maxBreachProbability`.
 * Use it to set `risk_per_trade_pct` from evidence instead of a fixed preset.
 * Returns 0 when even the smallest grid step is too risky.
 */
export function maxSafeRiskPerTrade(
  rMultiples: number[],
  opts: {
    drawdownLimit: number;
    maxBreachProbability: number;
    horizonTrades: number;
    grid?: number[];
    simulations?: number;
    blockLength?: number;
    seed?: number;
  },
): { riskPerTrade: number; probDrawdownBreach: number } {
  const grid = opts.grid ?? [0.0025, 0.005, 0.0075, 0.01, 0.0125, 0.015, 0.02, 0.025, 0.03];
  let best = { riskPerTrade: 0, probDrawdownBreach: NaN };
  for (const risk of [...grid].sort((a, b) => a - b)) {
    const mc = monteCarloTrades(rMultiples, {
      riskPerTrade: risk,
      drawdownLimit: opts.drawdownLimit,
      horizonTrades: opts.horizonTrades,
      simulations: opts.simulations ?? 5_000,
      blockLength: opts.blockLength,
      seed: opts.seed,
    });
    if (mc.probDrawdownBreach <= opts.maxBreachProbability) {
      best = { riskPerTrade: risk, probDrawdownBreach: mc.probDrawdownBreach };
    } else {
      break;
    }
  }
  return best;
}

/** Risk presets from docs/PAMM Risk Management.md, section 5.2. */
export const PAMM_TIER_PRESETS = [
  { tier: "$500", riskPerTrade: 0.02, maxDrawdown: 0.15, maxDailyDrawdown: 0.05 },
  { tier: "$2,500", riskPerTrade: 0.015, maxDrawdown: 0.1, maxDailyDrawdown: 0.04 },
  { tier: "$10,000+", riskPerTrade: 0.01, maxDrawdown: 0.08, maxDailyDrawdown: 0.03 },
] as const;

export interface TierAssessment {
  tier: string;
  riskPerTrade: number;
  maxDrawdown: number;
  probDrawdownBreach: number;
  probDailyBreach: number;
  drawdownP95: number;
  horizonVaR: number;
  horizonCVaR: number;
}

/**
 * Run the Monte Carlo for each PAMM preset: how likely is each account tier to trip its
 * own drawdown breakers over the horizon, given this strategy's trades?
 */
export function assessPammTiers(
  rMultiples: number[],
  opts: { horizonTrades: number; tradesPerDay?: number; simulations?: number; blockLength?: number; seed?: number },
): TierAssessment[] {
  return PAMM_TIER_PRESETS.map((p) => {
    const mc = monteCarloTrades(rMultiples, {
      riskPerTrade: p.riskPerTrade,
      drawdownLimit: p.maxDrawdown,
      dailyLossLimit: p.maxDailyDrawdown,
      tradesPerDay: opts.tradesPerDay ?? 1,
      horizonTrades: opts.horizonTrades,
      simulations: opts.simulations ?? 5_000,
      blockLength: opts.blockLength,
      seed: opts.seed,
    });
    return {
      tier: p.tier,
      riskPerTrade: p.riskPerTrade,
      maxDrawdown: p.maxDrawdown,
      probDrawdownBreach: mc.probDrawdownBreach,
      probDailyBreach: mc.probDailyBreach,
      drawdownP95: mc.drawdown.p95,
      horizonVaR: mc.horizonVaR,
      horizonCVaR: mc.horizonCVaR,
    };
  });
}
