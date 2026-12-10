/**
 * Performance and risk statistics for a backtest (or for live trade history in the same shape).
 */
import type { BacktestResult, TradeRecord } from "./types.ts";
import { filledTrades } from "./engine.ts";
import { dailyReturns, maxDrawdown, mean, stdDev, varReport } from "../risk/var.ts";
import type { VaRReport } from "../risk/var.ts";

export interface PerformanceReport {
  trades: number;
  signals: number;
  unfilled: number;
  invalid: number;
  won: number;
  lost: number;
  expired: number;
  winRate: number;
  avgWinR: number;
  avgLossR: number;
  /** Mean net R per filled trade, after costs. The single most important number. */
  expectancyR: number;
  /** Standard error of expectancyR; expectancy should be > 2 standard errors from zero. */
  expectancyStdErr: number;
  /** expectancyR / expectancyStdErr. */
  tStat: number;
  profitFactor: number;
  avgCostR: number;
  totalReturn: number;
  maxDrawdown: number;
  longestLosingStreak: number;
  exposure: number;
  avgBarsHeld: number;
  /** Mean / stdev of per-trade returns. */
  sharpePerTrade: number;
  /** Annualised Sharpe from calendar-day returns (days without trades count as 0). */
  sharpeAnnualised: number;
  sortinoAnnualised: number;
  /** VaR/CVaR of per-trade account returns. */
  tradeVaR95: VaRReport;
  /** VaR/CVaR of calendar-day account returns, comparable with max_daily_drawdown_pct. */
  dailyVaR99: VaRReport;
  rMultiples: number[];
}

function longestLosingStreak(trades: TradeRecord[]): number {
  let cur = 0;
  let best = 0;
  for (const t of trades) {
    if (t.netR < 0) {
      cur++;
      best = Math.max(best, cur);
    } else cur = 0;
  }
  return best;
}

/** Calendar-day returns between the first and last bar, filling quiet days with 0. */
function calendarDayReturns(result: BacktestResult, trades: TradeRecord[]): number[] {
  if (!result.from || !result.to) return [];
  const traded = dailyReturns(trades.map((t) => ({ at: t.exitTime as string, ret: t.ret })));
  const byDay = new Map<string, number>();
  const tradedDays = [...new Set(trades.map((t) => (t.exitTime as string).slice(0, 10)))].sort();
  tradedDays.forEach((d, k) => byDay.set(d, traded[k]));
  const out: number[] = [];
  const start = new Date(result.from.slice(0, 10) + "T00:00:00Z");
  const end = new Date(result.to.slice(0, 10) + "T00:00:00Z");
  for (let d = start; d <= end; d = new Date(d.getTime() + 86_400_000)) {
    out.push(byDay.get(d.toISOString().slice(0, 10)) ?? 0);
  }
  return out;
}

/**
 * @param periodsPerYear trading days per year for annualisation: 252 for FX/indices/metals,
 *   365 for crypto.
 */
export function performance(result: BacktestResult, periodsPerYear = 252): PerformanceReport {
  const filled = filledTrades(result);
  const rs = filled.map((t) => t.netR);
  const wins = rs.filter((r) => r > 0);
  const losses = rs.filter((r) => r < 0);
  const rets = filled.map((t) => t.ret);
  const eqCurve = result.equity.map((p) => p.equity);
  const days = calendarDayReturns(result, filled);
  const dMean = mean(days);
  const dSd = stdDev(days);
  const downside = Math.sqrt(mean(days.map((d) => Math.min(0, d) ** 2)));
  const se = stdDev(rs) / Math.sqrt(rs.length);
  const exp = mean(rs);
  const grossWin = wins.reduce((a, b) => a + b, 0);
  const grossLoss = -losses.reduce((a, b) => a + b, 0);

  return {
    trades: filled.length,
    signals: result.trades.length,
    unfilled: result.trades.filter((t) => t.outcome === "UNFILLED").length,
    invalid: result.trades.filter((t) => t.outcome === "INVALID").length,
    won: filled.filter((t) => t.outcome === "WON").length,
    lost: filled.filter((t) => t.outcome === "LOST").length,
    expired: filled.filter((t) => t.outcome === "EXPIRED").length,
    winRate: filled.length ? wins.length / filled.length : NaN,
    avgWinR: wins.length ? mean(wins) : 0,
    avgLossR: losses.length ? mean(losses) : 0,
    expectancyR: exp,
    expectancyStdErr: se,
    tStat: se > 0 ? exp / se : NaN,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? Infinity : NaN,
    avgCostR: filled.length ? mean(filled.map((t) => t.costR)) : 0,
    totalReturn: eqCurve.length ? eqCurve[eqCurve.length - 1] / eqCurve[0] - 1 : 0,
    maxDrawdown: maxDrawdown(eqCurve),
    longestLosingStreak: longestLosingStreak(filled),
    exposure: result.exposure,
    avgBarsHeld: filled.length ? mean(filled.map((t) => t.barsHeld)) : 0,
    sharpePerTrade: stdDev(rets) > 0 ? mean(rets) / stdDev(rets) : NaN,
    sharpeAnnualised: dSd > 0 ? (dMean / dSd) * Math.sqrt(periodsPerYear) : NaN,
    sortinoAnnualised: downside > 0 ? (dMean / downside) * Math.sqrt(periodsPerYear) : NaN,
    tradeVaR95: varReport(rets, 0.95),
    dailyVaR99: varReport(days, 0.99),
    rMultiples: rs,
  };
}
