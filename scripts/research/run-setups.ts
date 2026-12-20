/**
 * Backtest every fixed-rule setup on every downloaded history file and apply the go-live gate.
 *
 *   node --experimental-strip-types scripts/research/run-setups.ts --data data/history --out out/research
 *
 * For each symbol x timeframe x setup: the first 70% of bars is in-sample, the last 30% is the
 * out-of-sample test the gate grades, plus a 4-fold walk-forward to show whether results hold up
 * over time. Costs are SYMBOL_COSTS, stops are hard (INTRABAR), a bar touching both stop and target
 * counts as a loss (WORST). Seeded random entries with the same costs are the baseline to beat.
 *
 * Writes REPORT.md (also printed) and results.json. Exit code is always 0: this is research,
 * not a deploy gate.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseCsvBars } from "../../packages/backtest/data.ts";
import { runInOutOfSample, walkForward } from "../../packages/backtest/engine.ts";
import { evaluateGate } from "../../packages/backtest/gate.ts";
import { performance } from "../../packages/backtest/metrics.ts";
import { costFor } from "../../packages/backtest/live-scoring.ts";
import { SETUPS } from "../../packages/backtest/setups.ts";
import { randomEntryStrategy } from "../../packages/backtest/strategies.ts";
import type { BacktestConfig, Strategy } from "../../packages/backtest/types.ts";
import { mean, stdDev } from "../../packages/risk/var.ts";

function flag(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const dataDir = flag("data", "data/history");
const outDir = flag("out", "out/research");
const split = Number(flag("split", "0.7"));
const only = flag("setups", "").split(",").filter(Boolean);
const minBars = Number(flag("min-bars", "1000"));

const CRYPTO = new Set(["BTCUSD", "ETHUSD"]);
const setups: Record<string, () => Strategy> = {
  ...Object.fromEntries(Object.entries(SETUPS).filter(([k]) => only.length === 0 || only.includes(k)).map(([k, v]) => [k, () => v])),
  // Same trade frequency order of magnitude as the setups; fresh seed per run so it is reproducible.
  "random (baseline)": () => randomEntryStrategy(0.02, 7),
};

interface Row {
  symbol: string;
  timeframe: string;
  setup: string;
  bars: number;
  from: string;
  to: string;
  isTrades: number;
  isExpectancy: number;
  oosTrades: number;
  oosWinRate: number;
  oosExpectancy: number;
  oosTStat: number;
  oosPF: number;
  oosMaxDD: number;
  oosAvgCostR: number;
  wfExpectancies: number[];
  pass: boolean;
  failed: string[];
  oosR: number[];
}

const files = readdirSync(dataDir).filter((f) => /^[A-Z0-9._]+_\d+[mhdw]\.csv$/.test(f)).sort();
const rows: Row[] = [];
for (const file of files) {
  const [symbol, tfPart] = file.replace(/\.csv$/, "").split("_");
  const timeframe = tfPart;
  const bars = parseCsvBars(readFileSync(join(dataDir, file), "utf8"));
  if (bars.length < minBars) {
    console.log(`skip ${file}: only ${bars.length} bars`);
    continue;
  }
  const midPrice = bars[Math.floor(bars.length / 2)].c;
  const cost = costFor(symbol, midPrice);
  const config: Partial<BacktestConfig> = {
    stopMode: "INTRABAR",
    sameBarPolicy: "WORST",
    spread: cost.spread,
    slippageBps: cost.slippageBps,
    riskPerTrade: 0.02,
    ttlBars: 20,
    lookback: 400,
    warmupBars: 250,
  };
  const periodsPerYear = CRYPTO.has(symbol) ? 365 : 252;
  for (const [name, make] of Object.entries(setups)) {
    const t0 = Date.now();
    const { inSample, outOfSample } = runInOutOfSample({ symbol, timeframe, bars, strategy: make(), config }, split);
    const gate = evaluateGate(outOfSample, inSample, { riskPerTrade: 0.02, periodsPerYear });
    const wf = walkForward({ symbol, timeframe, bars, strategy: make(), config }, 4, 0.3).map((r) => performance(r, periodsPerYear).expectancyR);
    const o = gate.outOfSample;
    rows.push({
      symbol, timeframe, setup: name, bars: bars.length, from: bars[0].t, to: bars.at(-1)!.t,
      isTrades: gate.inSample?.trades ?? 0, isExpectancy: gate.inSample?.expectancyR ?? NaN,
      oosTrades: o.trades, oosWinRate: o.winRate, oosExpectancy: o.expectancyR, oosTStat: o.tStat, oosPF: o.profitFactor,
      oosMaxDD: o.maxDrawdown, oosAvgCostR: o.avgCostR, wfExpectancies: wf, pass: gate.pass,
      failed: gate.checks.filter((c) => !c.pass).map((c) => c.name), oosR: o.rMultiples,
    });
    console.log(`${symbol} ${timeframe} ${name}: OOS ${o.trades} trades, ${o.expectancyR.toFixed(3)}R, t ${o.tStat.toFixed(2)} (${Date.now() - t0} ms)`);
  }
}

const f = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : "–");
const pct = (x: number) => (Number.isFinite(x) ? `${(x * 100).toFixed(0)}%` : "–");

// Pool out-of-sample trades per setup and timeframe across symbols: one rule, many markets.
const pooled = new Map<string, number[]>();
for (const r of rows) {
  const k = `${r.setup}|${r.timeframe}`;
  pooled.set(k, [...(pooled.get(k) ?? []), ...r.oosR]);
}
const pooledRows = [...pooled.entries()].map(([k, rs]) => {
  const [setup, timeframe] = k.split("|");
  const m = rs.length ? mean(rs) : NaN;
  const se = rs.length > 1 ? stdDev(rs) / Math.sqrt(rs.length) : NaN;
  const gains = rs.filter((x) => x > 0).reduce((a, b) => a + b, 0);
  const losses = -rs.filter((x) => x < 0).reduce((a, b) => a + b, 0);
  return { setup, timeframe, trades: rs.length, expectancy: m, t: m / se, pf: losses > 0 ? gains / losses : Infinity, win: rs.filter((x) => x > 0).length / (rs.length || 1) };
}).sort((a, b) => b.expectancy - a.expectancy);

const lines: string[] = [
  `# Setup backtests (${new Date().toISOString().slice(0, 10)})`,
  "",
  `Out-of-sample = last ${pct(1 - split)} of each file. Hard stops, stop-first on ambiguous bars, SYMBOL_COSTS, 20-bar TTL (60 for Donchian), 2% risk.`,
  "Go-live gate: ≥100 OOS trades, expectancy ≥ 0.10R, t ≥ 2, PF ≥ 1.2, max DD ≤ 15%, OOS keeps ≥ 50% of in-sample expectancy, Monte Carlo breach odds.",
  "",
  `**Passed the gate: ${rows.filter((r) => r.pass && !r.setup.startsWith("random")).length} of ${rows.filter((r) => !r.setup.startsWith("random")).length} setup × market runs.**`,
  "",
  "## Pooled out-of-sample results per setup (all symbols)",
  "",
  "| Setup | TF | Trades | Win rate | Expectancy (R) | t | PF |",
  "|---|---|---|---|---|---|---|",
  ...pooledRows.map((p) => `| ${p.setup} | ${p.timeframe} | ${p.trades} | ${pct(p.win)} | ${f(p.expectancy, 3)} | ${f(p.t)} | ${f(p.pf)} |`),
  "",
  "## Per market",
  "",
  "| Symbol | TF | Setup | IS trades | IS exp | OOS trades | Win | OOS exp (R) | t | PF | Max DD | Cost (R) | Walk-forward exp by fold | Gate |",
  "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|",
  ...rows.map((r) =>
    `| ${r.symbol} | ${r.timeframe} | ${r.setup} | ${r.isTrades} | ${f(r.isExpectancy, 3)} | ${r.oosTrades} | ${pct(r.oosWinRate)} | ${f(r.oosExpectancy, 3)} | ` +
    `${f(r.oosTStat)} | ${f(r.oosPF)} | ${pct(r.oosMaxDD)} | ${f(r.oosAvgCostR)} | ${r.wfExpectancies.map((x) => f(x)).join(" / ")} | ` +
    `${r.pass ? "PASS" : "fail"} |`
  ),
  "",
  "## Data",
  "",
  ...[...new Map(rows.map((r) => [`${r.symbol} ${r.timeframe}`, r])).values()].map((r) => `- ${r.symbol} ${r.timeframe}: ${r.bars} bars, ${r.from.slice(0, 10)} → ${r.to.slice(0, 10)}`),
];
const md = lines.join("\n") + "\n";
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "REPORT.md"), md);
writeFileSync(join(outDir, "results.json"), JSON.stringify({ rows: rows.map(({ oosR: _r, ...r }) => r), pooled: pooledRows }, null, 2));
console.log(md);
