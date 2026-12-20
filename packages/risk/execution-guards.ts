/**
 * Pre-trade risk guards for agent-trade's execution path (docs/Gap Analysis.md, E1-E6).
 *
 * Every function here is pure, so it is tested with `node --test packages/risk/*.test.ts`.
 * The rule throughout: when an input is missing or unreadable the answer is "do not trade",
 * never a default that lets the order through.
 */
import { MIN_NET_RR, netRewardRisk, type Side } from "../strategy/signal-discipline.ts";

/** Hard ceiling on the loss of one trade, as a fraction of sizing equity. */
export const MAX_TRADE_RISK_PCT = 0.03;

/** Cap on the summed risk of every open and pending leg (plus the new one), as a fraction of equity. */
export const MAX_OPEN_RISK_PCT = 0.06;

/** user_trades statuses whose risk is still at stake. */
export const ACTIVE_TRADE_STATUSES = ["OPEN", "PENDING", "PROCESSING", "VPS_PENDING", "VPS_PROCESSING", "PAPER_OPEN"] as const;

/** Statuses that never reach the broker. */
export const PAPER_TRADE_STATUSES = ["PAPER_OPEN"] as const;

export type Verdict = { ok: true } | { ok: false; reason: string };

function positive(n: unknown): number | null {
  const v = Number(n);
  return Number.isFinite(v) && v > 0 ? v : null;
}

// ----------------------------------------------------------------------------------------------
// Sizing capital (live broker equity)
// ----------------------------------------------------------------------------------------------

/**
 * Capital to size a trade from. A live account sizes from the lower of its stored capital and the
 * broker's live equity, so a stale `portfolio_capital` (or the agents' $5,000 default) can never
 * size a real order. `liveEquity` null means paper: the stored capital is all there is.
 * Returns null (do not trade) when the capital, or a live account's equity, is not a positive number.
 */
export function sizingCapital(storedCapital: unknown, liveEquity: number | null, isLive: boolean): number | null {
  const stored = positive(storedCapital);
  if (stored === null) return null;
  if (!isLive) return stored;
  const equity = positive(liveEquity);
  if (equity === null) return null;
  return Math.min(stored, equity);
}

// ----------------------------------------------------------------------------------------------
// Risk settings (E2: missing or invalid settings mean no trade)
// ----------------------------------------------------------------------------------------------

export interface UserRiskInputs {
  risk_per_trade_pct?: unknown;
  max_daily_drawdown_pct?: unknown;
}

/** Returns a reason when a user's risk settings cannot size a trade safely, or null when they can. */
export function invalidRiskSettings(user: UserRiskInputs): string | null {
  const risk = positive(user.risk_per_trade_pct);
  if (risk === null) return `risk_per_trade_pct is missing or invalid (${String(user.risk_per_trade_pct)})`;
  if (risk > 0.2) return `risk_per_trade_pct ${risk} is above the 20% schema limit`;
  return null;
}

/**
 * Risk per trade after the "house money" (PHM) setting. PHM may lower the risk but never raise it
 * above the user's configured risk: profits are not a reason to bet more (E6).
 */
export function cappedRiskPct(baseRiskPct: number, phmRiskPct: unknown, phmActive: boolean): number {
  const phm = positive(phmRiskPct);
  if (!phmActive || phm === null) return baseRiskPct;
  return Math.min(baseRiskPct, phm);
}

/** Largest loss one trade may take: the user's own risk, and never more than MAX_TRADE_RISK_PCT. */
export function maxTradeRiskUsd(capital: number, baseRiskPct: number): number {
  return capital * Math.min(baseRiskPct, MAX_TRADE_RISK_PCT);
}

// ----------------------------------------------------------------------------------------------
// Daily loss breaker (E3)
// ----------------------------------------------------------------------------------------------

export type DailyLossDecision =
  | { action: "allow" }
  | { action: "initialise"; startingEquity: number }
  | { action: "block"; reason: string };

/**
 * Compare equity (not balance) with the day's starting equity. With no starting equity the breaker
 * cannot run, so the caller must record today's starting equity first (`initialise`) and block if
 * that write fails; it is never skipped.
 */
export function dailyLossDecision(equity: number | null, dailyStartingEquity: unknown, maxDailyLossPct: unknown): DailyLossDecision {
  const eq = positive(equity);
  if (eq === null) return { action: "block", reason: "equity is unknown, so the daily loss limit cannot be checked" };
  const limit = positive(maxDailyLossPct) ?? 0.05;
  if (dailyStartingEquity === null || dailyStartingEquity === undefined || dailyStartingEquity === "") {
    return { action: "initialise", startingEquity: eq };
  }
  const start = positive(dailyStartingEquity);
  if (start === null) return { action: "block", reason: `daily starting equity is invalid (${String(dailyStartingEquity)})` };
  const floor = start * (1 - limit);
  if (eq < floor) {
    return {
      action: "block",
      reason: `daily loss limit hit: equity ${eq.toFixed(2)} is below ${floor.toFixed(2)} (${(limit * 100).toFixed(1)}% under the day's start of ${start.toFixed(2)})`,
    };
  }
  return { action: "allow" };
}

// ----------------------------------------------------------------------------------------------
// Portfolio open risk (E4)
// ----------------------------------------------------------------------------------------------

export interface ActiveLeg {
  user_id?: string | null;
  status?: string | null;
  risk_amount?: unknown;
}

/** Summed risk of active legs, optionally for one user and/or only legs that reach the broker. */
export function sumOpenRisk(legs: ActiveLeg[], opts: { userId?: string; liveOnly?: boolean } = {}): number {
  const paper = new Set<string>(PAPER_TRADE_STATUSES);
  const active = new Set<string>(ACTIVE_TRADE_STATUSES);
  let total = 0;
  for (const l of legs) {
    if (!active.has(String(l.status))) continue;
    if (opts.liveOnly && paper.has(String(l.status))) continue;
    if (opts.userId !== undefined && l.user_id !== opts.userId) continue;
    const r = Number(l.risk_amount);
    if (Number.isFinite(r) && r > 0) total += r;
  }
  return total;
}

/** Open risk plus the new trade's risk must stay within `capPct` of equity. */
export function openRiskCheck(openRiskUsd: number, newRiskUsd: number, equity: number, capPct = MAX_OPEN_RISK_PCT): Verdict {
  const eq = positive(equity);
  if (eq === null) return { ok: false, reason: "equity is unknown, so open risk cannot be capped" };
  if (!Number.isFinite(openRiskUsd) || !Number.isFinite(newRiskUsd) || newRiskUsd < 0) {
    return { ok: false, reason: "open risk could not be measured" };
  }
  const cap = eq * capPct;
  const total = openRiskUsd + newRiskUsd;
  if (total > cap + 1e-9) {
    return {
      ok: false,
      reason: `portfolio open risk cap: $${openRiskUsd.toFixed(2)} open + $${newRiskUsd.toFixed(2)} new = $${total.toFixed(2)}, above ${(capPct * 100).toFixed(0)}% of equity ($${cap.toFixed(2)})`,
    };
  }
  return { ok: true };
}

// ----------------------------------------------------------------------------------------------
// Point value and position size (E6)
// ----------------------------------------------------------------------------------------------

/** Units per lot. CADJPY was missing from the agents' table (E6). */
export const CONTRACT_SIZES: Record<string, number> = {
  UKOIL: 1000, USOIL: 1000, XAUUSD: 100, XAGUSD: 5000,
  US30: 1, NAS100: 1, SPX500: 1, GER30: 1, JP225: 100,
  BTCUSD: 1, ETHUSD: 1,
  EURUSD: 100000, GBPUSD: 100000, USDJPY: 100000,
  AUDUSD: 100000, NZDUSD: 100000, USDCAD: 100000, USDCHF: 100000,
  EURJPY: 100000, GBPJPY: 100000, CADJPY: 100000, AUDJPY: 100000, EURGBP: 100000,
  AAPL: 1, MSFT: 1, NVDA: 1, AMZN: 1, TSLA: 1, META: 1, GOOGL: 1,
};

/**
 * US dollars gained or lost per 1.0 price move on 1 lot. Profit is paid in the quote currency, so a
 * pair quoted in JPY, CHF or CAD is converted to dollars: USDJPY/USDCHF/USDCAD divide by their own
 * price, other JPY crosses by USDJPY. Returns null when a needed rate is missing.
 */
export function pointValueUsd(symbol: string, price: number, usdjpy: number | null, contractSize?: number): number | null {
  const s = symbol.toUpperCase();
  const cs = contractSize ?? CONTRACT_SIZES[s] ?? 100000;
  const px = positive(price);
  if (s === "JP225") {
    const uj = positive(usdjpy);
    return uj === null ? null : cs / uj;
  }
  if (s === "USDJPY" || s === "USDCHF" || s === "USDCAD") return px === null ? null : cs / px;
  if (s.endsWith("JPY")) {
    const uj = positive(usdjpy);
    return uj === null ? null : cs / uj;
  }
  if (s === "GER30" || s === "EURGBP") return cs * 1.1;
  return cs;
}

export type SizeResult =
  | { ok: true; volume: number; riskUsd: number }
  | { ok: false; reason: string; minLotRiskUsd: number };

/**
 * Lots for a trade whose loss at the stop must not exceed `riskBudgetUsd`. The volume is rounded
 * down to the broker step and capped at `lotCeiling`. When even the minimum lot would lose more
 * than the budget the trade is rejected, never clamped up to the minimum lot (E6).
 */
export function sizePosition(input: {
  riskBudgetUsd: number;
  pointsAtRisk: number;
  pointValueUsd: number;
  volumeStep: number;
  lotCeiling: number;
}): SizeResult {
  const { riskBudgetUsd, pointsAtRisk, pointValueUsd: pv, volumeStep, lotCeiling } = input;
  const perLot = pointsAtRisk * pv;
  const minLotRiskUsd = Number.isFinite(perLot) ? perLot * volumeStep : NaN;
  if (!(pointsAtRisk > 0) || !(pv > 0) || !(volumeStep > 0)) {
    return { ok: false, reason: "stop distance or point value is not positive", minLotRiskUsd };
  }
  if (!(riskBudgetUsd > 0)) return { ok: false, reason: "no risk budget", minLotRiskUsd };
  // Round to whole steps; the small epsilon keeps 0.03 / 0.01 from flooring to 2 steps.
  const steps = Math.floor(Math.min(riskBudgetUsd / perLot, lotCeiling) / volumeStep + 1e-9);
  if (steps < 1) {
    return {
      ok: false,
      reason: `the minimum ${volumeStep} lot risks $${minLotRiskUsd.toFixed(2)}, above the $${riskBudgetUsd.toFixed(2)} budget`,
      minLotRiskUsd,
    };
  }
  const volume = Number((steps * volumeStep).toFixed(2));
  return { ok: true, volume, riskUsd: volume * perLot };
}

// ----------------------------------------------------------------------------------------------
// Reward to risk after the stop is adjusted (E1)
// ----------------------------------------------------------------------------------------------

/**
 * Net reward to risk to Target 2 with the stop that will actually be sent. agent-trade widens stops
 * (ATR floor, spread buffer, minimum distance, pivot buffer) after the agents checked R:R, and never
 * moves the target, so the plan must be checked again here.
 */
export function executionRewardRisk(symbol: string, side: string, entry: number, stop: number, target: number, minNet = MIN_NET_RR): Verdict & { net: number } {
  const s = String(side).toUpperCase();
  const dir: Side | null = s === "LONG" || s === "BUY" ? "LONG" : s === "SHORT" || s === "SELL" ? "SHORT" : null;
  if (dir === null) return { ok: false, net: 0, reason: `invalid side "${side}"` };
  if (!(entry > 0) || !(stop > 0) || !(target > 0)) return { ok: false, net: 0, reason: "entry, stop or target 2 is missing" };
  const rr = netRewardRisk(symbol, dir, entry, stop, target);
  if (rr.net < minNet) {
    return {
      ok: false,
      net: rr.net,
      reason: `net R:R to target 2 is ${rr.net.toFixed(2)} with the executed stop ${stop} (minimum ${minNet})`,
    };
  }
  return { ok: true, net: rr.net };
}

/**
 * The stop R is measured from in the position manager: the stop actually sent at execution, then the
 * agent's initial stop, then the current stop (which trailing moves, so it is the last resort).
 */
export function riskBasisStop(stopPlan: { executed_stop?: unknown; initial?: unknown; stop?: unknown } | null | undefined): number | null {
  return positive(stopPlan?.executed_stop) ?? positive(stopPlan?.initial) ?? positive(stopPlan?.stop);
}

// ----------------------------------------------------------------------------------------------
// Manual execution claim (E5)
// ----------------------------------------------------------------------------------------------

export type ClaimDecision = { claim: true } | { claim: false; reason: string };

/**
 * May an operator's manual execute claim this signal? The caller then claims it with a
 * compare-and-set on `execution_claimed_at` (the value read here), so two clicks, or a click and
 * the APPROVED webhook, cannot both execute it.
 *   - `tradeLegs` is the number of user_trades rows already created for the signal; null means the
 *     count could not be read, which refuses.
 *   - A signal already claimed may be claimed again only when its earlier run ended without
 *     creating any trade (for example the desk REJECTED it) and it is not APPROVED or ACTIVE.
 */
export function manualClaimDecision(
  opp: { status?: string | null; execution_claimed_at?: string | null },
  tradeLegs: number | null,
): ClaimDecision {
  if (tradeLegs === null) return { claim: false, reason: "could not check for existing trades" };
  if (tradeLegs > 0) return { claim: false, reason: `signal already has ${tradeLegs} trade leg(s)` };
  if (!opp.execution_claimed_at) return { claim: true };
  const status = String(opp.status ?? "").toUpperCase();
  if (status === "APPROVED" || status === "ACTIVE") {
    return { claim: false, reason: `signal is ${status} and already claimed for execution at ${opp.execution_claimed_at}` };
  }
  return { claim: true };
}
