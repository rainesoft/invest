// Runs under Node >= 22.18 (`node --test packages/backtest/*.test.ts`) and Deno (`deno test`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { costFor, scoreOpportunity, type ScoreInput } from "./live-scoring.ts";
import type { Bar } from "./types.ts";

const T0 = Date.parse("2026-12-18T12:00:00Z");
const STEP = 30 * 60_000;
const at = (i: number) => new Date(T0 + i * STEP).toISOString();

/**
 * Bars 0..n-1; bar 0 is the one the signal is created in. A flat closed bar at its open is
 * prepended: the replay takes its reference price from the last bar closed before the signal.
 */
function bars(rows: [number, number, number, number][]): Bar[] {
  const o0 = rows[0][0];
  return [{ t: at(-1), o: o0, h: o0, l: o0, c: o0, v: 1 }, ...rows.map(([o, h, l, c], i) => ({ t: at(i), o, h, l, c, v: 1 }))];
}

// A gold SELL LIMIT above the market, stored the way agent-day stores it (order_type, not type).
const shortLimit: ScoreInput = {
  symbol: "XAUUSD",
  timeframe: "30m",
  side: "SHORT",
  created_at: new Date(T0 + 60_000).toISOString(),
  entry_plan_json: { price: 3646, order_type: "SELL LIMIT", max_holding_bars: 20 },
  stop_plan_json: { stop: 3664 },
  take_profit_json: { tp: 3617, tp1: 3628, tp2: 3617 },
};

const flat = (n: number, p = 3640): [number, number, number, number][] => Array.from({ length: n }, () => [p, p + 2, p - 2, p]);

test("a sell limit above the market does not fill on bars that never reach it", () => {
  const b = bars(flat(25));
  const end = new Date(T0 + 30 * STEP);
  const s = scoreOpportunity(shortLimit, b, end);
  assert.ok(s);
  assert.equal(s.status, "EXPIRED");
  assert.equal(s.exit_reason, "UNFILLED");
  assert.equal(s.r_multiple, null, "unfilled orders do not count as 0R");
});

test("unfilled is not final before the time-to-live has passed in real time", () => {
  const b = bars(flat(5));
  assert.equal(scoreOpportunity(shortLimit, b, new Date(T0 + 5 * STEP)), null);
});

test("a filled short that reaches the target wins, net of costs", () => {
  const b = bars([
    ...flat(1),
    [3640, 3647, 3639, 3645], // fills at 3646
    [3645, 3646, 3630, 3632],
    [3632, 3633, 3615, 3618], // target 3617
  ]);
  const s = scoreOpportunity(shortLimit, b, new Date(T0 + 10 * STEP));
  assert.ok(s);
  assert.equal(s.status, "WON");
  assert.equal(s.exit_reason, "TAKE_PROFIT");
  assert.ok(s.gross_r! > 1.5 && s.gross_r! < 1.7);
  assert.ok(s.cost_r! > 0);
  assert.ok(Math.abs(s.r_multiple! - (s.gross_r! - s.cost_r!)) < 0.002);
});

test("a hard stop exits at the planned level, -1R plus costs", () => {
  const b = bars([
    ...flat(1),
    [3640, 3647, 3639, 3645], // fills at 3646
    [3645, 3670, 3644, 3669], // touches the 3664 stop
  ]);
  const s = scoreOpportunity(shortLimit, b, new Date(T0 + 10 * STEP));
  assert.ok(s);
  assert.equal(s.status, "LOST");
  assert.equal(s.exit_reason, "STOP_INTRABAR");
  assert.equal(s.exit_price, 3664);
  assert.ok(Math.abs(s.gross_r! + 1) < 0.001, `gross ${s.gross_r}`);
  assert.ok(s.r_multiple! < -1);
});

test("a gap through the stop exits at the open, worse than -1R", () => {
  const b = bars([...flat(1), [3640, 3647, 3639, 3645], [3680, 3690, 3675, 3685]]);
  const s = scoreOpportunity(shortLimit, b, new Date(T0 + 10 * STEP));
  assert.ok(s);
  assert.equal(s.exit_price, 3680);
  assert.ok(s.gross_r! < -1.5);
});

test("target and stop on one bar count as a loss", () => {
  const b = bars([
    ...flat(1),
    [3640, 3647, 3639, 3645], // fills
    [3645, 3705, 3610, 3640], // touches the target and the stop
  ]);
  const s = scoreOpportunity(shortLimit, b, new Date(T0 + 10 * STEP));
  assert.ok(s);
  assert.equal(s.status, "LOST");
  assert.equal(s.exit_reason, "STOP_INTRABAR");
});

test("an open trade with no exit yet stays pending", () => {
  const b = bars([...flat(1), [3640, 3647, 3639, 3645], [3645, 3650, 3638, 3644]]);
  assert.equal(scoreOpportunity(shortLimit, b, new Date(T0 + 3 * STEP)), null);
});

test("rows without levels are closed as unscoreable instead of retried forever", () => {
  const s = scoreOpportunity({ ...shortLimit, stop_plan_json: {} }, bars(flat(3)));
  assert.equal(s?.exit_reason, "UNSCOREABLE");
  assert.equal(s?.r_multiple, null);
});

test("unknown symbols get a proportional default cost", () => {
  assert.equal(costFor("XAUUSD", 3600).spread, 0.35);
  assert.ok(Math.abs(costFor("ZZZ", 100).spread - 0.04) < 1e-9);
});
