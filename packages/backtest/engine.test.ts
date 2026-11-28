// Runs under Node >= 22.18 (`node --test packages/backtest/*.test.ts`) and Deno (`deno test`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { filledTrades, runBacktest, runInOutOfSample, walkForward } from "./engine.ts";
import type { Bar, Signal, Strategy } from "./types.ts";

const T0 = Date.parse("2026-01-05T00:00:00Z");
const STEP = 30 * 60_000;

/** Flat bars at 100, then the given [o, h, l, c] bars. Signal is taken at the close of the last flat bar. */
function series(flat: number, tail: [number, number, number, number][]): Bar[] {
  const bars: Bar[] = [];
  for (let i = 0; i < flat; i++) bars.push({ t: new Date(T0 + i * STEP).toISOString(), o: 100, h: 100.2, l: 99.8, c: 100, v: 1 });
  tail.forEach(([o, h, l, c], k) => bars.push({ t: new Date(T0 + (flat + k) * STEP).toISOString(), o, h, l, c, v: 1 }));
  return bars;
}

/** Emits `signal` once, at bar index `at`. */
const once = (at: number, signal: Signal): Strategy => (ctx) => (ctx.index === at ? signal : null);

const LONG_MKT: Signal = { side: "LONG", entryType: "MARKET", entry: 100, stop: 99, takeProfit: 102 };
const cfg = { warmupBars: 0, riskPerTrade: 0.01, startingEquity: 10_000 };

test("strategy never sees future bars and respects lookback", () => {
  const bars = series(300, []);
  let calls = 0;
  runBacktest({
    symbol: "X",
    timeframe: "30m",
    bars,
    config: { warmupBars: 10, lookback: 50 },
    strategy: (ctx) => {
      calls++;
      assert.equal(ctx.bars[ctx.bars.length - 1].t, bars[ctx.index].t, "last visible bar is the just-closed bar");
      assert.ok(ctx.bars.length <= 50);
      assert.ok(Object.isFrozen(ctx.bars));
      return null;
    },
  });
  assert.equal(calls, 300 - 10 - 1); // never asked on the final bar
});

test("market order fills at next open and wins at the target", () => {
  const bars = series(5, [[100, 102.5, 99.9, 102.2]]);
  const r = runBacktest({ symbol: "X", timeframe: "30m", bars, strategy: once(4, LONG_MKT), config: cfg });
  const [t] = filledTrades(r);
  assert.equal(t.outcome, "WON");
  assert.equal(t.fillPrice, 100);
  assert.equal(t.exitPrice, 102);
  assert.equal(t.grossR, 2);
  assert.ok(Math.abs(r.equity[r.equity.length - 1].equity - 10_200) < 1e-9);
});

test("bar-close stop ignores wicks but exits on a close beyond the stop", () => {
  const bars = series(5, [
    [100, 100.5, 98.9, 99.5], // wick below 99, close above: survives
    [99.5, 99.6, 98.7, 98.8], // close below stop
  ]);
  const r = runBacktest({ symbol: "X", timeframe: "30m", bars, strategy: once(4, LONG_MKT), config: cfg });
  const [t] = filledTrades(r);
  assert.equal(t.exitReason, "STOP_CLOSE");
  assert.equal(t.exitPrice, 98.8);
  assert.ok(Math.abs(t.grossR - -1.2) < 1e-9, "bar-close stops can lose more than 1R");
});

test("catastrophic intrabar stop at 2x risk beyond the stop", () => {
  const bars = series(5, [[100, 100.1, 96.5, 99.5]]);
  const r = runBacktest({ symbol: "X", timeframe: "30m", bars, strategy: once(4, LONG_MKT), config: cfg });
  const [t] = filledTrades(r);
  assert.equal(t.exitReason, "CATASTROPHIC");
  assert.equal(t.exitPrice, 97);
  assert.equal(t.grossR, -3);
});

test("same bar touching stop and target: WORST takes the stop, BEST the target", () => {
  const bars = series(5, [[100, 102.5, 98.5, 100]]);
  const worst = runBacktest({ symbol: "X", timeframe: "30m", bars, strategy: once(4, LONG_MKT), config: { ...cfg, stopMode: "INTRABAR" } });
  const best = runBacktest({
    symbol: "X",
    timeframe: "30m",
    bars,
    strategy: once(4, LONG_MKT),
    config: { ...cfg, stopMode: "INTRABAR", sameBarPolicy: "BEST" },
  });
  assert.equal(filledTrades(worst)[0].outcome, "LOST");
  assert.equal(filledTrades(worst)[0].grossR, -1);
  assert.equal(filledTrades(best)[0].outcome, "WON");
});

test("gap through the stop at the open exits at the open", () => {
  const bars = series(5, [[100, 100.3, 99.6, 100], [98, 98.2, 97.5, 98]]);
  const r = runBacktest({ symbol: "X", timeframe: "30m", bars, strategy: once(4, LONG_MKT), config: { ...cfg, stopMode: "INTRABAR" } });
  const [t] = filledTrades(r);
  assert.equal(t.exitPrice, 98);
  assert.equal(t.grossR, -2);
});

test("buy limit fills at the better of open and limit; unfilled limits expire after TTL", () => {
  const limit: Signal = { side: "LONG", entryType: "LIMIT", entry: 99.5, stop: 98.5, takeProfit: 101.5, ttlBars: 3 };
  const filled = runBacktest({
    symbol: "X",
    timeframe: "30m",
    bars: series(5, [[99.4, 99.6, 99.2, 99.5], [99.5, 101.6, 99.4, 101.4]]),
    strategy: once(4, limit),
    config: cfg,
  });
  const [t] = filledTrades(filled);
  assert.equal(t.fillPrice, 99.4, "opened below the limit, so filled at the open");
  assert.equal(t.outcome, "WON");

  const unfilled = runBacktest({ symbol: "X", timeframe: "30m", bars: series(12, []), strategy: once(4, limit), config: cfg });
  assert.equal(unfilled.trades[0].outcome, "UNFILLED");
  assert.equal(filledTrades(unfilled).length, 0);
});

test("limit fill on the same bar as the target is not credited under WORST", () => {
  const limit: Signal = { side: "LONG", entryType: "LIMIT", entry: 99.5, stop: 98.5, takeProfit: 101, ttlBars: 5 };
  const bars = series(5, [[100, 101.2, 99.4, 100.5], [100.5, 101.3, 100.2, 101]]);
  const r = runBacktest({ symbol: "X", timeframe: "30m", bars, strategy: once(4, limit), config: cfg });
  const [t] = filledTrades(r);
  assert.equal(t.fillIndex, 5);
  assert.equal(t.exitIndex, 6, "target only counts from the bar after an intrabar fill");
});

test("plans that gap through their stop before filling are INVALID", () => {
  const stopEntry: Signal = { side: "LONG", entryType: "STOP", entry: 100.5, stop: 99.5, takeProfit: 102.5 };
  const r = runBacktest({ symbol: "X", timeframe: "30m", bars: series(5, [[103, 103.2, 102.9, 103]]), strategy: once(4, stopEntry), config: cfg });
  assert.equal(r.trades[0].outcome, "INVALID");
});

test("signals with impossible geometry are rejected", () => {
  const bad: Signal = { side: "LONG", entryType: "MARKET", entry: 100, stop: 101, takeProfit: 102 };
  const r = runBacktest({ symbol: "X", timeframe: "30m", bars: series(10, []), strategy: once(4, bad), config: cfg });
  assert.equal(r.trades[0].outcome, "INVALID");
});

test("open trades are closed at the open after TTL and marked to market", () => {
  const s: Signal = { ...LONG_MKT, ttlBars: 3 };
  const bars = series(5, [[100, 100.4, 99.8, 100.2], [100.2, 100.5, 100, 100.3], [100.3, 100.6, 100.1, 100.4], [100.5, 100.7, 100.3, 100.6]]);
  const r = runBacktest({ symbol: "X", timeframe: "30m", bars, strategy: once(4, s), config: cfg });
  const [t] = filledTrades(r);
  assert.equal(t.exitReason, "TTL");
  assert.equal(t.outcome, "EXPIRED");
  assert.equal(t.exitPrice, 100.5);
  assert.ok(Math.abs(t.grossR - 0.5) < 1e-9);
});

test("spread and slippage are charged in R", () => {
  const bars = series(5, [[100, 102.5, 99.9, 102.2]]);
  const r = runBacktest({ symbol: "X", timeframe: "30m", bars, strategy: once(4, LONG_MKT), config: { ...cfg, spread: 0.1, slippageBps: 5 } });
  const [t] = filledTrades(r);
  const expectedCost = 0.1 + ((100 + 102) * 5) / 10_000;
  assert.ok(Math.abs(t.costR - expectedCost) < 1e-9);
  assert.ok(Math.abs(t.netR - (2 - expectedCost)) < 1e-9);
});

test("only one position at a time", () => {
  const always: Strategy = (ctx) => ({ ...LONG_MKT, entry: ctx.bars[ctx.bars.length - 1].c, stop: 90, takeProfit: 110, ttlBars: 50 });
  const r = runBacktest({ symbol: "X", timeframe: "30m", bars: series(40, []), strategy: always, config: cfg });
  assert.equal(filledTrades(r).length, 1);
});

test("rejects unsorted bars", () => {
  const bars = series(5, []);
  [bars[1], bars[2]] = [bars[2], bars[1]];
  assert.throws(() => runBacktest({ symbol: "X", timeframe: "30m", bars, strategy: () => null }));
});

test("out-of-sample run only trades after the split; walk-forward folds cover the tail", () => {
  const bars = series(400, []);
  const seen: string[] = [];
  const spy: Strategy = (ctx) => {
    seen.push(ctx.bars[ctx.bars.length - 1].t);
    return null;
  };
  runInOutOfSample({ symbol: "X", timeframe: "30m", bars, strategy: spy, config: { warmupBars: 20 } }, 0.75);
  const cutTime = bars[300].t;
  const oosCalls = seen.filter((t) => t >= cutTime);
  assert.equal(oosCalls[0], cutTime, "first out-of-sample decision is at the split");
  const folds = walkForward({ symbol: "X", timeframe: "30m", bars, strategy: () => null, config: { warmupBars: 20 } }, 4, 0.5);
  assert.equal(folds.length, 4);
  assert.equal(folds[3].to, bars[399].t);
});
