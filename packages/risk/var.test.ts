// Runs under Node >= 22.18 (`node --test packages/risk packages/backtest`) and Deno (`deno test`).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assessPammTiers,
  cornishFisherVaR,
  dailyReturns,
  historicalCVaR,
  historicalVaR,
  invNormCdf,
  maxDrawdown,
  maxSafeRiskPerTrade,
  monteCarloTrades,
  parametricCVaR,
  parametricVaR,
  quantile,
  rMultiplesToReturns,
  seededRandom,
  varReport,
} from "./var.ts";

const close = (a: number, b: number, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol, `${a} vs ${b}`);

test("invNormCdf matches known z-scores", () => {
  close(invNormCdf(0.5), 0, 1e-9);
  close(invNormCdf(0.95), 1.6448536, 1e-6);
  close(invNormCdf(0.99), 2.3263479, 1e-6);
  close(invNormCdf(0.01), -2.3263479, 1e-6);
  assert.throws(() => invNormCdf(1));
});

test("quantile interpolates linearly", () => {
  assert.equal(quantile([1, 2, 3, 4, 5], 0.5), 3);
  close(quantile([1, 2, 3, 4], 0.25), 1.75);
});

test("historical VaR and CVaR on a known sample", () => {
  // 100 returns: -0.10, -0.09, ..., -0.01, then 90 returns of +0.01
  const returns = [...Array.from({ length: 10 }, (_, i) => -(10 - i) / 100), ...Array(90).fill(0.01)];
  const v = historicalVaR(returns, 0.95);
  const cv = historicalCVaR(returns, 0.95);
  // 5th percentile sits between -0.06 and -0.05
  assert.ok(v > 0.05 && v < 0.06, `VaR ${v}`);
  // average of worst tail (-0.10..-0.06) = 0.08
  close(cv, 0.08, 1e-9);
  assert.ok(cv >= v, "CVaR must be at least VaR");
});

test("VaR is zero when there are no losses", () => {
  assert.equal(historicalVaR([0.01, 0.02, 0.03], 0.95), 0);
});

test("parametric VaR/CVaR follow the normal formulas", () => {
  const rand = seededRandom(7);
  // Box-Muller normal(0, 0.01)
  const xs = Array.from({ length: 20_000 }, () => {
    const u = Math.max(rand(), 1e-12);
    const v = rand();
    return 0.01 * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  });
  close(parametricVaR(xs, 0.99), 0.0233, 0.0008);
  close(parametricCVaR(xs, 0.99), 0.0267, 0.0008);
  // On normal data the three methods should agree closely
  close(historicalVaR(xs, 0.99), parametricVaR(xs, 0.99), 0.0015);
  close(cornishFisherVaR(xs, 0.99), parametricVaR(xs, 0.99), 0.0015);
});

test("fat tails: historical and Cornish-Fisher VaR exceed Gaussian VaR", () => {
  const rand = seededRandom(11);
  const n = () => {
    const u = Math.max(rand(), 1e-12);
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
  };
  // 90% calm days, 10% volatile days: negative skew, excess kurtosis around 9
  const xs = Array.from({ length: 20_000 }, () => (rand() < 0.1 ? -0.004 + 0.03 * n() : 0.001 + 0.008 * n()));
  const rep = varReport(xs, 0.99);
  assert.ok(rep.skewness < 0);
  assert.ok(rep.excessKurtosis > 3);
  assert.ok(rep.historicalVaR > rep.parametricVaR, "Gaussian VaR understates fat-tailed risk");
  assert.ok(rep.cornishFisherVaR > rep.parametricVaR);
  assert.equal(rep.observations, 20_000);
});

test("maxDrawdown and dailyReturns", () => {
  close(maxDrawdown([100, 120, 90, 130, 117]), 0.25);
  const days = dailyReturns([
    { at: "2026-01-01T10:00:00Z", ret: 0.1 },
    { at: "2026-01-01T15:00:00Z", ret: -0.1 },
    { at: "2026-01-02T09:00:00Z", ret: 0.02 },
  ]);
  assert.equal(days.length, 2);
  close(days[0], 1.1 * 0.9 - 1);
  close(days[1], 0.02);
});

test("rMultiplesToReturns scales by risk per trade", () => {
  assert.deepEqual(rMultiplesToReturns([2, -1], 0.01), [0.02, -0.01]);
});

test("Monte Carlo is reproducible with a seed", () => {
  const rs = [2, -1, -1, 1.5, -1, 2.2, -1, 0.5];
  const a = monteCarloTrades(rs, { simulations: 2_000, seed: 3, horizonTrades: 50 });
  const b = monteCarloTrades(rs, { simulations: 2_000, seed: 3, horizonTrades: 50 });
  assert.deepEqual(a, b);
});

test("Monte Carlo: always-losing strategy breaches; risk scales breach probability", () => {
  const losing = monteCarloTrades([-1], { riskPerTrade: 0.02, drawdownLimit: 0.15, horizonTrades: 20, simulations: 100 });
  assert.equal(losing.probDrawdownBreach, 1);
  assert.equal(losing.probLoss, 1);
  close(losing.drawdown.worst, 1 - 0.98 ** 20, 1e-9);
  assert.equal(losing.losingStreak.median, 20);

  const rs = [2, -1, -1, 1.5, -1, 2.2, -1, 0.5, -1, 1.8];
  const low = monteCarloTrades(rs, { riskPerTrade: 0.005, drawdownLimit: 0.1, horizonTrades: 200, simulations: 3_000 });
  const high = monteCarloTrades(rs, { riskPerTrade: 0.03, drawdownLimit: 0.1, horizonTrades: 200, simulations: 3_000 });
  assert.ok(high.probDrawdownBreach > low.probDrawdownBreach);
  assert.ok(high.drawdown.p95 > low.drawdown.p95);
  assert.ok(high.horizonCVaR >= high.horizonVaR);
});

test("Monte Carlo daily breach needs a daily limit", () => {
  const rs = [-1, -1, -1, 3];
  const noDaily = monteCarloTrades(rs, { simulations: 200 });
  assert.ok(Number.isNaN(noDaily.probDailyBreach));
  const daily = monteCarloTrades(rs, { simulations: 500, riskPerTrade: 0.02, dailyLossLimit: 0.03, tradesPerDay: 3, horizonTrades: 30 });
  assert.ok(daily.probDailyBreach > 0);
});

test("block bootstrap keeps streaks together", () => {
  // Ten losses then ten wins: block resampling should produce longer losing streaks than i.i.d.
  const rs = [...Array(10).fill(-1), ...Array(10).fill(1.2)];
  const iid = monteCarloTrades(rs, { simulations: 2_000, horizonTrades: 40, blockLength: 1 });
  const blocks = monteCarloTrades(rs, { simulations: 2_000, horizonTrades: 40, blockLength: 10 });
  assert.ok(blocks.losingStreak.median > iid.losingStreak.median);
});

test("maxSafeRiskPerTrade picks the largest grid step under the breach cap", () => {
  const rs = [2, -1, -1, 1.5, -1, 2.2, -1, 0.5, -1, 1.8];
  const res = maxSafeRiskPerTrade(rs, { drawdownLimit: 0.15, maxBreachProbability: 0.05, horizonTrades: 200, simulations: 2_000 });
  assert.ok(res.riskPerTrade > 0);
  assert.ok(res.probDrawdownBreach <= 0.05);
  const none = maxSafeRiskPerTrade([-1], { drawdownLimit: 0.05, maxBreachProbability: 0.01, horizonTrades: 50, simulations: 200 });
  assert.equal(none.riskPerTrade, 0);
});

test("assessPammTiers covers the three documented presets", () => {
  const rs = [2, -1, -1, 1.5, -1, 2.2, -1, 0.5, -1, 1.8];
  const tiers = assessPammTiers(rs, { horizonTrades: 100, simulations: 1_000 });
  assert.equal(tiers.length, 3);
  assert.deepEqual(tiers.map((t) => t.riskPerTrade), [0.02, 0.015, 0.01]);
  for (const t of tiers) assert.ok(t.probDrawdownBreach >= 0 && t.probDrawdownBreach <= 1);
});
