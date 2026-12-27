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

import { pullbackConfirmed, quietReversion } from "./setups.ts";

const fx = (rows: number[][]): Bar[] => rows.map(([o, h, l, c], i) => bar(i, o, h, l, c));

test("pullback-confirmed: trend, 1 ATR pullback to the 20 EMA, then a confirming close", () => {
  const rows: number[][] = [];
  let p = 1.1;
  for (let i = 0; i < 240; i++) { const o = p; p += 0.0005; rows.push([o, p + 0.0004, o - 0.0004, p]); }
  for (let i = 0; i < 5; i++) { const o = p; p -= 0.0012; rows.push([o, o + 0.0002, p - 0.0003, p]); }
  const confirm = [p, p + 0.003, p - 0.0002, p + 0.0028];
  const s = pullbackConfirmed({ symbol: "EURUSD", timeframe: "30m", index: 245, bars: fx([...rows, confirm]) });
  assert.equal(s?.side, "LONG");
  assert.equal(s?.setup, "PULLBACK_CONFIRMED");
  // Target is exactly 2R.
  assert.ok(Math.abs((s!.takeProfit - s!.entry) - 2 * (s!.entry - s!.stop)) < 1e-9);
  // Without the confirming close (a bar that does not clear the previous high), no signal.
  const weak = [p, p + 0.0002, p - 0.0002, p + 0.0001];
  assert.equal(pullbackConfirmed({ symbol: "EURUSD", timeframe: "30m", index: 245, bars: fx([...rows, weak]) }), null);
});

test("quiet-reversion: only in a quiet trendless regime, back inside the 2 sd band", () => {
  const rows: number[][] = [];
  for (let i = 0; i < 260; i++) {
    const amp = i < 200 ? 0.008 : 0.003; // loud, then quiet: the current ATR is in the lowest third
    const c = 1.1 + amp * Math.sin(i / 3);
    rows.push([c, c + amp * 0.4, c - amp * 0.4, c]);
  }
  const spike = [1.104, 1.1052, 1.1038, 1.105];
  const back = [1.105, 1.1051, 1.1039, 1.104];
  const s = quietReversion({ symbol: "EURUSD", timeframe: "30m", index: 261, bars: fx([...rows, spike, back]) });
  assert.equal(s?.side, "SHORT");
  assert.ok(s!.takeProfit < s!.entry && s!.stop > s!.entry);
  // Same pattern while volatility is high (no quiet regime): no signal.
  const loud = rows.map((r, i) => (i >= 200 ? [r[0], r[3] + 0.0032, r[3] - 0.0032, r[3]] : r));
  assert.equal(quietReversion({ symbol: "EURUSD", timeframe: "30m", index: 261, bars: fx([...loud, spike, back]) }), null);
});

test("new setups skip when the spread is over 10% of the ATR", () => {
  // A dead-flat EURUSD series: ATR far below 10x the 1.2-pip spread.
  const rows = Array.from({ length: 262 }, () => [1.1, 1.10002, 1.09998, 1.1]);
  assert.equal(pullbackConfirmed({ symbol: "EURUSD", timeframe: "30m", index: 261, bars: fx(rows) }), null);
  assert.equal(quietReversion({ symbol: "EURUSD", timeframe: "30m", index: 261, bars: fx(rows) }), null);
});
