import { test } from "node:test";
import assert from "node:assert/strict";
import type { Bar } from "./types.ts";
import { bracket, donchianBreakout, efficiencyRatio, emaSeries, liquiditySweep, rangeFade, SETUPS } from "./setups.ts";
import { barsToCsv, dropFormingBar, fetchHistory } from "./metaapi-history.ts";
import { parseCsvBars } from "./data.ts";
import { runBacktest } from "./engine.ts";

const T0 = Date.UTC(2026, 0, 5);
const bar = (i: number, o: number, h: number, l: number, c: number): Bar => ({ t: new Date(T0 + i * 1_800_000).toISOString(), o, h, l, c, v: 1 });

/** Sideways series oscillating between 100 and 104. */
function range(n: number, amp = 2): Bar[] {
  return Array.from({ length: n }, (_, i) => {
    const c = 102 + amp * Math.sin(i / 3);
    return bar(i, c, c + 0.3, c - 0.3, c);
  });
}

test("emaSeries seeds with the simple mean", () => {
  const e = emaSeries([1, 2, 3, 4], 2);
  assert.ok(Number.isNaN(e[0]));
  assert.equal(e[1], 1.5);
  assert.equal(e[2], 3 * (2 / 3) + 1.5 / 3);
});

test("efficiencyRatio is 1 for a straight line and low for chop", () => {
  const line = Array.from({ length: 60 }, (_, i) => bar(i, 100 + i, 101 + i, 99 + i, 100 + i));
  assert.equal(efficiencyRatio(line, 48), 1);
  assert.ok(efficiencyRatio(range(60), 48) < 0.25);
});

test("bracket rejects trades below 1.5 net reward:risk", () => {
  // XAUUSD costs 0.35 spread: 10 risk / 15 reward is 1.5 gross but under 1.5 net.
  assert.equal(bracket("XAUUSD", "LONG", 2000, 1990, 2015, "X"), null);
  const ok = bracket("XAUUSD", "LONG", 2000, 1990, 2020, "X");
  assert.equal(ok?.takeProfit, 2020);
  assert.equal(bracket("XAUUSD", "SHORT", 2000, 1990, 1980, "X"), null, "stop on the wrong side");
});

test("rangeFade fades a probe of the range top back to the middle", () => {
  const bars = range(80, 4); // 98 to 106
  const n = bars.length;
  bars.push(bar(n, 105.6, 106.5, 104.8, 105.0)); // probes above 106, closes back inside, bearish
  const s = rangeFade({ symbol: "TEST", timeframe: "30m", index: n, bars });
  assert.ok(s, "expected a signal");
  assert.equal(s.side, "SHORT");
  assert.ok(s.stop > 106.5);
  assert.ok(s.takeProfit < 103 && s.takeProfit > 101);
});

test("liquiditySweep buys a sweep of the swing low that closes back above it", () => {
  const bars = range(60);
  const n = bars.length;
  const swingLow = Math.min(...bars.slice(n - 30, n - 2).map((b) => b.l));
  bars.push(bar(n, swingLow + 0.4, swingLow + 1.2, swingLow - 0.8, swingLow + 1.0));
  const s = liquiditySweep({ symbol: "TEST", timeframe: "30m", index: n, bars });
  assert.ok(s, "expected a signal");
  assert.equal(s.side, "LONG");
  assert.ok(s.stop < swingLow - 0.8);
});

test("every setup runs through the engine without look-ahead errors", () => {
  const bars = range(600);
  for (const [name, rule] of Object.entries(SETUPS)) {
    const r = runBacktest({ symbol: "TEST", timeframe: "30m", bars, strategy: rule, config: { warmupBars: 250, lookback: 400, stopMode: "INTRABAR" } });
    assert.ok(r.trades.every((t) => t.fillIndex === undefined || t.fillIndex > t.signalIndex), name);
  }
});

test("fetchHistory pages backwards until it reaches the start date", async () => {
  const step = 1_800_000;
  const end = Date.UTC(2026, 0, 10);
  const calls: string[] = [];
  const fake = (async (url: string) => {
    calls.push(url);
    const start = Date.parse(decodeURIComponent(new URL(url).searchParams.get("startTime")!));
    const first = Math.floor(start / step) * step;
    const candles = Array.from({ length: 100 }, (_, k) => {
      const t = first - k * step;
      return { time: new Date(t).toISOString(), open: 1, high: 2, low: 0.5, close: 1.5, tickVolume: 3 };
    }).reverse();
    return new Response(JSON.stringify(candles), { status: 200 });
  }) as unknown as typeof fetch;
  const bars = await fetchHistory("XAUUSD", "30m", {
    token: "t", accountId: "a", region: "london",
    from: new Date(end - 250 * step).toISOString(), to: new Date(end).toISOString(), pageSize: 100, fetchImpl: fake,
  });
  assert.equal(calls.length, 3);
  assert.equal(bars.length, 251);
  assert.ok(bars.every((b, i) => i === 0 || Date.parse(b.t) - Date.parse(bars[i - 1].t) === step));
  assert.ok(calls.every((u) => !u.includes("auth-token")), "token stays in the header");
});

test("history CSV round-trips and the forming bar is dropped", () => {
  const bars = [bar(0, 1, 2, 0.5, 1.5), bar(1, 1.5, 2, 1, 1.8)];
  assert.deepEqual(parseCsvBars(barsToCsv(bars)), bars);
  assert.equal(dropFormingBar(bars, "30m", T0 + 1_800_000 + 60_000).length, 1);
  assert.equal(dropFormingBar(bars, "30m", T0 + 2 * 1_800_000).length, 2);
});

test("donchianBreakout fires on the first close above the 55-bar high only", () => {
  const bars = range(100);
  const n = bars.length;
  bars.push(bar(n, 104, 106.5, 103.8, 106)); // first close above the range
  const s = donchianBreakout({ symbol: "TEST", timeframe: "4h", index: n, bars });
  assert.ok(s, "expected a signal");
  assert.equal(s.side, "LONG");
  assert.equal(s.ttlBars, 60);
  assert.ok(Math.abs((s.takeProfit - s.entry) / (s.entry - s.stop) - 3) < 1e-9);
  bars.push(bar(n + 1, 106, 107.5, 105.8, 107)); // second close beyond: no new signal
  assert.equal(donchianBreakout({ symbol: "TEST", timeframe: "4h", index: n + 1, bars }), null);
});

test("fetchHistory keeps the pages it has when MetaApi fails further back", async () => {
  const step = 3_600_000;
  const end = Date.UTC(2026, 0, 10);
  let n = 0;
  const fake = (async () => {
    n++;
    if (n > 1) return new Response("{}", { status: 404 });
    const candles = Array.from({ length: 50 }, (_, k) => ({ time: new Date(end - (49 - k) * step).toISOString(), open: 1, high: 2, low: 0.5, close: 1.5 }));
    return new Response(JSON.stringify(candles), { status: 200 });
  }) as unknown as typeof fetch;
  const bars = await fetchHistory("XAUUSD", "1h", { token: "t", accountId: "a", region: "london", from: new Date(end - 500 * step).toISOString(), to: new Date(end).toISOString(), fetchImpl: fake });
  assert.equal(bars.length, 50);
});
