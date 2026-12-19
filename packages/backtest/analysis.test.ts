// Tests for metrics, the go-live gate, signal replay and data loading.
import { test } from "node:test";
import assert from "node:assert/strict";
import { performance } from "./metrics.ts";
import { evaluateGate, gateMarkdown } from "./gate.ts";
import { fromOpportunityRow, replaySignals } from "./replay.ts";
import { barsFromPtiRows, parseCsvBars } from "./data.ts";
import { runBacktest } from "./engine.ts";
import { randomEntryStrategy, smaCrossStrategy } from "./strategies.ts";
import { DEFAULT_CONFIG } from "./types.ts";
import type { BacktestResult, Bar, TradeRecord } from "./types.ts";
import { seededRandom } from "../risk/var.ts";

const DAY = 86_400_000;
const D0 = Date.parse("2026-01-01T12:00:00Z");

/** A result with one filled trade per day, with the given net R-multiples. */
function resultFromR(rs: number[], risk = 0.01): BacktestResult {
  let eq = 10_000;
  const trades: TradeRecord[] = rs.map((r, k) => {
    const t = new Date(D0 + k * DAY).toISOString();
    eq *= 1 + r * risk;
    return {
      signalIndex: k, signalTime: t, side: "LONG", entryType: "MARKET", plannedEntry: 100, stop: 99, takeProfit: 102,
      outcome: r > 0 ? "WON" : "LOST", fillIndex: k, fillTime: t, fillPrice: 100, exitIndex: k, exitTime: t, exitPrice: 100 + r,
      exitReason: r > 0 ? "TAKE_PROFIT" : "STOP_CLOSE", grossR: r, costR: 0, netR: r, ret: r * risk, equityAfter: eq, barsHeld: 1,
    };
  });
  const equity = [{ t: new Date(D0 - DAY).toISOString(), equity: 10_000 }, ...trades.map((t) => ({ t: t.exitTime as string, equity: t.equityAfter }))];
  return {
    symbol: "X", timeframe: "30m", config: { ...DEFAULT_CONFIG, riskPerTrade: risk },
    from: equity[0].t, to: equity[equity.length - 1].t, bars: rs.length, trades, equity, exposure: 0.1,
  };
}

/** Repeating pattern of wins and losses with positive expectancy. */
const edge = (n: number) => Array.from({ length: n }, (_, i) => ([2, -1, 1.5, -1, 2, -1, 1.8, -1][i % 8]));

test("performance computes win rate, expectancy, profit factor, drawdown", () => {
  const p = performance(resultFromR([2, -1, -1, 2]));
  assert.equal(p.trades, 4);
  assert.equal(p.winRate, 0.5);
  assert.equal(p.expectancyR, 0.5);
  assert.equal(p.profitFactor, 2);
  assert.equal(p.longestLosingStreak, 2);
  assert.ok(Math.abs(p.maxDrawdown - (1 - 0.99 * 0.99)) < 1e-9);
  assert.ok(p.tradeVaR95.historicalCVaR >= p.tradeVaR95.historicalVaR);
});

test("gate passes a robust edge and fails a coin flip", () => {
  const good = evaluateGate(resultFromR(edge(240)), resultFromR(edge(400)), { seed: 1 });
  assert.equal(good.pass, true, gateMarkdown("good", good));
  assert.equal(good.pammTiers.length, 3);

  const rand = seededRandom(5);
  const coin = Array.from({ length: 240 }, () => (rand() < 0.5 ? 1 : -1));
  const bad = evaluateGate(resultFromR(coin), undefined, { seed: 1 });
  assert.equal(bad.pass, false);
  assert.ok(bad.checks.some((c) => c.name.startsWith("expectancy") && !c.pass));
});

test("gate flags too few trades and out-of-sample decay", () => {
  const few = evaluateGate(resultFromR(edge(40)));
  assert.ok(few.checks.find((c) => c.name === "out-of-sample trades")?.pass === false);

  const strongIn = resultFromR(Array.from({ length: 300 }, (_, i) => (i % 2 ? 3 : -1)));
  const weakOut = resultFromR(Array.from({ length: 300 }, (_, i) => (i % 2 ? 1.4 : -1)));
  const decay = evaluateGate(weakOut, strongIn);
  assert.ok(decay.checks.find((c) => c.name.includes("out-of-sample / in-sample"))?.pass === false);
});

test("gate's Monte Carlo blocks risk settings that would trip the breakers", () => {
  const thin = Array.from({ length: 300 }, (_, i) => ([1.3, -1, 1.3, -1, -1, 1.3, 1.3, -1][i % 8]));
  const r = evaluateGate(resultFromR(thin), undefined, { riskPerTrade: 0.05, minExpectancyR: 0, minTStat: 0, minProfitFactor: 1, maxDrawdown: 1, maxDailyCVaR99: 1 });
  const dd = r.checks.find((c) => c.name.startsWith("P(drawdown"));
  assert.ok(dd && !dd.pass, "5% per trade on a thin edge should breach a 15% drawdown limit too often");
  assert.ok(gateMarkdown("t", r).includes("FAIL"));
});

test("fromOpportunityRow reads the same fields as resolve-outcomes", () => {
  const s = fromOpportunityRow({
    id: "abc", side: "SHORT", created_at: "2026-02-01T10:05:00Z",
    entry_plan_json: { price: 2400, order_type: "SELL_LIMIT" }, stop_plan_json: { stop: 2410 }, take_profit_json: { tp: 2380 },
  });
  assert.deepEqual(
    { side: s?.side, type: s?.entryType, entry: s?.entry, stop: s?.stop, tp: s?.takeProfit, id: s?.sourceId },
    { side: "SHORT", type: "LIMIT", entry: 2400, stop: 2410, tp: 2380, id: "abc" },
  );
  assert.equal(fromOpportunityRow({ side: "LONG", created_at: "2026-02-01T10:05:00Z", entry_plan_json: {} }), null);
});

test("replay starts each recorded signal on the first bar opening after it", () => {
  const bars: Bar[] = [];
  for (let i = 0; i < 40; i++) {
    const p = 100 + (i >= 10 ? (i - 9) * 0.5 : 0); // flat, then trending up
    bars.push({ t: new Date(Date.parse("2026-02-01T00:00:00Z") + i * 30 * 60_000).toISOString(), o: p, h: p + 0.3, l: p - 0.3, c: p, v: 1 });
  }
  const sig = { createdAt: "2026-02-01T04:10:00Z", side: "LONG" as const, entryType: "MARKET" as const, entry: 100, stop: 99, takeProfit: 102 };
  // 04:10 is inside the 04:00 bar (index 8); it can only fill at the 04:30 open (index 9).
  const r = replaySignals("X", "30m", bars, [sig, { ...sig, createdAt: "2026-02-01T04:20:00Z" }], { riskPerTrade: 0.01 });
  const filled = r.trades.filter((t) => t.fillIndex !== undefined);
  assert.equal(filled.length, 2, "overlapping recorded signals are each graded");
  assert.equal(filled[0].fillIndex, 9);
  assert.equal(filled[0].outcome, "WON");
  assert.ok(r.equity[r.equity.length - 1].equity > 10_000);
});

test("market_data_pti revisions: FIRST keeps what agents saw, LATEST the correction", () => {
  const rows = [
    { ts: "2026-03-01T00:30:00Z", o: 2, h: 3, l: 1, c: 2, revision: 0 },
    { ts: "2026-03-01T00:00:00Z", o: 1, h: 2, l: 0.5, c: 1.5, revision: 0 },
    { ts: "2026-03-01T00:00:00Z", o: 1, h: 2.5, l: 0.5, c: 2.2, revision: 1 },
    { ts: "2026-03-01T01:00:00Z", o: "bad", h: 3, l: 1, c: 2, revision: 0 },
  ];
  const first = barsFromPtiRows(rows, "FIRST");
  const latest = barsFromPtiRows(rows, "LATEST");
  assert.equal(first.length, 2);
  assert.equal(first[0].c, 1.5);
  assert.equal(latest[0].c, 2.2);
  assert.ok(first[0].t < first[1].t);
});

test("parseCsvBars handles generic and MT5 exports", () => {
  const generic = parseCsvBars("time,open,high,low,close,volume\n2026-01-01T00:30:00Z,2,3,1,2,10\n2026-01-01T00:00:00Z,1,2,0.5,1.5,5\n");
  assert.equal(generic.length, 2);
  assert.equal(generic[0].c, 1.5);
  const mt5 = parseCsvBars("<DATE>\t<TIME>\t<OPEN>\t<HIGH>\t<LOW>\t<CLOSE>\t<TICKVOL>\n2026.01.02\t10:00:00\t1\t2\t0.5\t1.5\t7\n");
  assert.equal(mt5[0].t, "2026-01-02T10:00:00.000Z");
  assert.equal(mt5[0].v, 7);
  assert.throws(() => parseCsvBars("a,b\n1,2\n"));
});

test("end to end: random entries on a random walk lose the costs and fail the gate", () => {
  const rand = seededRandom(9);
  const bars: Bar[] = [];
  let p = 2000;
  for (let i = 0; i < 6000; i++) {
    const o = p;
    const c = o * (1 + (rand() - 0.5) * 0.004);
    bars.push({ t: new Date(D0 + i * 30 * 60_000).toISOString(), o, h: Math.max(o, c) * (1 + rand() * 0.001), l: Math.min(o, c) * (1 - rand() * 0.001), c, v: 1 });
    p = c;
  }
  const config = { spread: 0.3, slippageBps: 1 };
  const random = runBacktest({ symbol: "XAUUSD", timeframe: "30m", bars, strategy: randomEntryStrategy(0.05, 3), config });
  const report = evaluateGate(random);
  assert.equal(report.pass, false);
  assert.ok(report.outOfSample.avgCostR > 0);
  assert.ok(report.outOfSample.trades > 100);
  // The baseline rule also runs end to end without errors.
  const sma = runBacktest({ symbol: "XAUUSD", timeframe: "30m", bars, strategy: smaCrossStrategy(), config });
  assert.ok(sma.trades.length > 0);
});

test("replay validates a limit against the last closed bar, not the bar forming at creation", () => {
  const t0 = Date.parse("2026-02-01T00:00:00Z");
  const mk = (i: number, o: number, h: number, l: number, c: number): Bar => ({ t: new Date(t0 + i * 1_800_000).toISOString(), o, h, l, c, v: 1 });
  const bars: Bar[] = [
    mk(0, 100, 100.2, 99.8, 100), // closed when the signal is made: sell limit 100.5 is above it
    mk(1, 100, 101.2, 99.9, 101), // forming at 00:31: closes above the limit (later knowledge)
    mk(2, 101, 101.1, 100.4, 100.6), // fills at the open (101, better than the limit)
    mk(3, 100.6, 100.7, 99.0, 99.1), // target
    mk(4, 99.1, 99.2, 99.0, 99.1),
  ];
  const sig = { createdAt: "2026-02-01T00:31:00Z", side: "SHORT" as const, entryType: "LIMIT" as const, entry: 100.5, stop: 102, takeProfit: 99.2 };
  const [t] = replaySignals("X", "30m", bars, [sig]).trades;
  assert.equal(t.outcome, "WON");
  assert.equal(t.fillIndex, 2);
  assert.equal(t.signalIndex, 0);
  // Without a closed bar before the signal there is no honest reference price: not graded.
  assert.equal(replaySignals("X", "30m", bars.slice(1), [sig]).trades.length, 0);
});
