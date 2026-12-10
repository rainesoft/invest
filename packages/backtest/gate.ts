/**
 * Go-live gate: the evidence a rule must show before it is allowed to trade client money.
 *
 * The gate looks at OUT-OF-SAMPLE results (data the rule was not designed on), compares them
 * with in-sample results to catch overfitting, and runs a Monte Carlo of the out-of-sample trades
 * at the PAMM risk settings to check the drawdown breakers are unlikely to trip.
 */
import type { BacktestResult } from "./types.ts";
import { performance } from "./metrics.ts";
import type { PerformanceReport } from "./metrics.ts";
import { assessPammTiers, monteCarloTrades } from "../risk/var.ts";
import type { MonteCarloResult, TierAssessment } from "../risk/var.ts";

export interface GateCriteria {
  /** Filled out-of-sample trades needed before any conclusion. */
  minTrades: number;
  /** Mean net R per trade after costs. */
  minExpectancyR: number;
  /** Expectancy must be this many standard errors above zero. */
  minTStat: number;
  minProfitFactor: number;
  /** Max historical drawdown in the out-of-sample run. */
  maxDrawdown: number;
  /** Out-of-sample expectancy must keep at least this share of in-sample expectancy. */
  minOosRetention: number;
  /** Monte Carlo: risk per trade and drawdown breaker to test against (PAMM settings). */
  riskPerTrade: number;
  drawdownLimit: number;
  dailyLossLimit: number;
  /** Highest acceptable probability of tripping the all-time drawdown breaker over the horizon. */
  maxProbDrawdownBreach: number;
  /** Highest acceptable probability of tripping the daily breaker at least once over the horizon. */
  maxProbDailyBreach: number;
  /** Trades in the forward horizon the Monte Carlo simulates (about a quarter of live trading). */
  horizonTrades: number;
  tradesPerDay: number;
  /** Block length for the bootstrap; > 1 keeps losing streaks together. */
  blockLength: number;
  /** 99% daily CVaR (expected loss on the worst 1% of days) must stay under this. */
  maxDailyCVaR99: number;
  periodsPerYear: number;
  seed: number;
}

/** Defaults match the $500 preset in docs/PAMM Risk Management.md (2% risk, 15% / 5% breakers). */
export const DEFAULT_GATE: GateCriteria = {
  minTrades: 100,
  minExpectancyR: 0.1,
  minTStat: 2,
  minProfitFactor: 1.2,
  maxDrawdown: 0.15,
  minOosRetention: 0.5,
  riskPerTrade: 0.02,
  drawdownLimit: 0.15,
  dailyLossLimit: 0.05,
  maxProbDrawdownBreach: 0.05,
  maxProbDailyBreach: 0.1,
  horizonTrades: 200,
  tradesPerDay: 1,
  blockLength: 5,
  maxDailyCVaR99: 0.05,
  periodsPerYear: 252,
  seed: 42,
};

export interface GateCheck {
  name: string;
  pass: boolean;
  actual: number;
  required: string;
}

export interface GateReport {
  pass: boolean;
  checks: GateCheck[];
  inSample?: PerformanceReport;
  outOfSample: PerformanceReport;
  monteCarlo: MonteCarloResult | null;
  pammTiers: TierAssessment[];
}

function check(name: string, actual: number, pass: boolean, required: string): GateCheck {
  return { name, actual, pass: Number.isFinite(actual) || actual === Infinity ? pass : false, required };
}

export function evaluateGate(
  outOfSample: BacktestResult,
  inSample?: BacktestResult,
  criteria: Partial<GateCriteria> = {},
): GateReport {
  const c: GateCriteria = { ...DEFAULT_GATE, ...criteria };
  const oos = performance(outOfSample, c.periodsPerYear);
  const ins = inSample ? performance(inSample, c.periodsPerYear) : undefined;
  const checks: GateCheck[] = [];

  checks.push(check("out-of-sample trades", oos.trades, oos.trades >= c.minTrades, `>= ${c.minTrades}`));
  checks.push(check("expectancy (R, after costs)", oos.expectancyR, oos.expectancyR >= c.minExpectancyR, `>= ${c.minExpectancyR}`));
  checks.push(check("expectancy t-stat", oos.tStat, oos.tStat >= c.minTStat, `>= ${c.minTStat}`));
  checks.push(check("profit factor", oos.profitFactor, oos.profitFactor >= c.minProfitFactor, `>= ${c.minProfitFactor}`));
  checks.push(check("max drawdown", oos.maxDrawdown, oos.maxDrawdown <= c.maxDrawdown, `<= ${c.maxDrawdown}`));
  checks.push(check("99% daily CVaR", oos.dailyVaR99.historicalCVaR, oos.dailyVaR99.historicalCVaR <= c.maxDailyCVaR99, `<= ${c.maxDailyCVaR99}`));

  if (ins) {
    const retention = ins.expectancyR > 0 ? oos.expectancyR / ins.expectancyR : NaN;
    checks.push(check("out-of-sample / in-sample expectancy", retention, retention >= c.minOosRetention, `>= ${c.minOosRetention}`));
  }

  let mc: MonteCarloResult | null = null;
  let tiers: TierAssessment[] = [];
  if (oos.rMultiples.length > 0) {
    mc = monteCarloTrades(oos.rMultiples, {
      riskPerTrade: c.riskPerTrade,
      drawdownLimit: c.drawdownLimit,
      dailyLossLimit: c.dailyLossLimit,
      tradesPerDay: c.tradesPerDay,
      horizonTrades: c.horizonTrades,
      blockLength: c.blockLength,
      seed: c.seed,
    });
    tiers = assessPammTiers(oos.rMultiples, {
      horizonTrades: c.horizonTrades,
      tradesPerDay: c.tradesPerDay,
      blockLength: c.blockLength,
      seed: c.seed,
    });
    checks.push(check(
      `P(drawdown >= ${c.drawdownLimit}) in ${c.horizonTrades} trades`,
      mc.probDrawdownBreach,
      mc.probDrawdownBreach <= c.maxProbDrawdownBreach,
      `<= ${c.maxProbDrawdownBreach}`,
    ));
    checks.push(check(
      `P(daily loss >= ${c.dailyLossLimit}) in ${c.horizonTrades} trades`,
      mc.probDailyBreach,
      mc.probDailyBreach <= c.maxProbDailyBreach,
      `<= ${c.maxProbDailyBreach}`,
    ));
  } else {
    checks.push({ name: "Monte Carlo", actual: NaN, pass: false, required: "needs filled trades" });
  }

  return { pass: checks.every((x) => x.pass), checks, inSample: ins, outOfSample: oos, monteCarlo: mc, pammTiers: tiers };
}

const pct = (x: number) => (Number.isFinite(x) ? `${(x * 100).toFixed(2)}%` : String(x));
const num = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : String(x));

/** Markdown summary for PR comments, Telegram ops channel or the admin dashboard. */
export function gateMarkdown(title: string, r: GateReport): string {
  const o = r.outOfSample;
  const lines = [
    `## ${title}: ${r.pass ? "PASS ✅" : "FAIL ❌"}`,
    "",
    "| Check | Actual | Required | |",
    "|---|---|---|---|",
    ...r.checks.map((x) => `| ${x.name} | ${num(x.actual, 3)} | ${x.required} | ${x.pass ? "✅" : "❌"} |`),
    "",
    "### Out-of-sample performance",
    `Trades ${o.trades} (won ${o.won}, lost ${o.lost}, expired ${o.expired}; ${o.unfilled} unfilled, ${o.invalid} invalid) · ` +
      `win rate ${pct(o.winRate)} · expectancy ${num(o.expectancyR)}R ± ${num(o.expectancyStdErr)} · PF ${num(o.profitFactor)} · ` +
      `avg cost ${num(o.avgCostR)}R`,
    `Return ${pct(o.totalReturn)} · max DD ${pct(o.maxDrawdown)} · Sharpe ${num(o.sharpeAnnualised)} · Sortino ${num(o.sortinoAnnualised)} · ` +
      `longest losing streak ${o.longestLosingStreak}`,
    "",
    "### Risk",
    `Per trade 95%: VaR ${pct(o.tradeVaR95.historicalVaR)} · CVaR ${pct(o.tradeVaR95.historicalCVaR)} (Gaussian VaR ${pct(o.tradeVaR95.parametricVaR)})`,
    `Daily 99%: VaR ${pct(o.dailyVaR99.historicalVaR)} · CVaR ${pct(o.dailyVaR99.historicalCVaR)} (Cornish-Fisher VaR ${pct(o.dailyVaR99.cornishFisherVaR)})`,
  ];
  if (r.monteCarlo) {
    const m = r.monteCarlo;
    lines.push(
      "",
      `### Monte Carlo (${m.simulations} paths × ${m.horizonTrades} trades at ${pct(m.riskPerTrade)} risk)`,
      `P(DD breach) ${pct(m.probDrawdownBreach)} · P(daily breach) ${pct(m.probDailyBreach)} · P(loss) ${pct(m.probLoss)}`,
      `Drawdown median ${pct(m.drawdown.median)} / p95 ${pct(m.drawdown.p95)} / p99 ${pct(m.drawdown.p99)}`,
      `Horizon return p5 ${pct(m.totalReturn.p5)} / median ${pct(m.totalReturn.median)} / p95 ${pct(m.totalReturn.p95)} · ` +
        `95% VaR ${pct(m.horizonVaR)} · CVaR ${pct(m.horizonCVaR)}`,
      "",
      "| PAMM preset | Risk/trade | DD breaker | P(DD breach) | P(daily breach) | DD p95 |",
      "|---|---|---|---|---|---|",
      ...r.pammTiers.map((t) =>
        `| ${t.tier} | ${pct(t.riskPerTrade)} | ${pct(t.maxDrawdown)} | ${pct(t.probDrawdownBreach)} | ${pct(t.probDailyBreach)} | ${pct(t.drawdownP95)} |`
      ),
    );
  }
  return lines.join("\n");
}
