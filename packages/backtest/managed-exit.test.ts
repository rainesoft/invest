// Managed-exit policy (PARTIAL_BREAKEVEN): 50% at TP1, rest to breakeven. Runs under Node >= 22.18.
import { test } from "node:test";
import assert from "node:assert/strict";
import { scoreManaged, scoreOpportunity, type ScoreInput } from "./live-scoring.ts";
import { runBacktest } from "./engine.ts";
import { compareExitPolicies, comparisonMarkdown } from "./managed-compare.ts";
import type { Bar, Signal } from "./types.ts";

const T0 = Date.parse("2026-12-18T12:00:00Z");
const STEP = 30 * 60_000;
const at = (i: number) => new Date(T0 + i * STEP).toISOString();
const NOW = new Date(T0 + 40 * STEP);

type Row = [number, number, number, number];
function bars(rows: Row[]): Bar[] {
  const o0 = rows[0][0];
  return [{ t: at(-1), o: o0, h: o0, l: o0, c: o0, v: 1 }, ...rows.map(([o, h, l, c], i) => ({ t: at(i), o, h, l, c, v: 1 }))];
}

// Gold SELL LIMIT 3646, stop 3664 (risk 18), TP1 3628 (1R), TP2 3617 (about 1.61R).
const shortLimit: ScoreInput = {
  symbol: "XAUUSD",
  timeframe: "30m",
  side: "SHORT",
  created_at: new Date(T0 + 60_000).toISOString(),
  entry_plan_json: { price: 3646, order_type: "SELL LIMIT", max_holding_bars: 20 },
  stop_plan_json: { stop: 3664 },
  take_profit_json: { tp: 3617, tp1: 3628, tp2: 3617 },
};

const FLAT: Row = [3640, 3642, 3638, 3640];
const FILL: Row = [3640, 3647, 3639, 3645]; // the limit fills at 3646
const TP1: Row = [3640, 3641, 3627, 3630]; // reaches TP1, stays below the entry
const RISK = 18;
// Costs per leg for XAUUSD: 0.35 spread + 1 bp slippage on each side.
const legCost = (exit: number) => 0.35 + ((3646 + exit) * 1) / 10_000;
const close = (a: number, b: number) => Math.abs(a - b) < 0.0011;

test("default policy is byte-identical to the scorer on main (fixture snapshot)", () => {
  // Values produced by scoreOpportunity before the exit policy existed.
  const fixtures: Record<string, [Row[], unknown]> = {
    tp2: [[FLAT, FILL, [3645, 3646, 3630, 3632], [3632, 3633, 3615, 3618]], {
      status: "WON", r_multiple: 1.551, gross_r: 1.611, cost_r: 0.06, filled_at: "2026-12-18T12:30:00.000Z", fill_price: 3646,
      closed_at: "2026-12-18T13:30:00.000Z", exit_price: 3617, exit_reason: "TAKE_PROFIT",
    }],
    stop: [[FLAT, FILL, [3645, 3670, 3644, 3669]], {
      status: "LOST", r_multiple: -1.06, gross_r: -1, cost_r: 0.06, filled_at: "2026-12-18T12:30:00.000Z", fill_price: 3646,
      closed_at: "2026-12-18T13:00:00.000Z", exit_price: 3664, exit_reason: "STOP_INTRABAR",
    }],
    ttl: [[FLAT, FILL, ...Array.from({ length: 24 }, (): Row => [3635, 3637, 3633, 3635])], {
      status: "WON", r_multiple: 0.551, gross_r: 0.611, cost_r: 0.06, filled_at: "2026-12-18T12:30:00.000Z", fill_price: 3646,
      closed_at: "2026-12-18T22:30:00.000Z", exit_price: 3635, exit_reason: "TTL",
    }],
  };
  for (const [name, [rows, expected]] of Object.entries(fixtures)) {
    const b = bars(rows);
    assert.deepEqual(scoreOpportunity(shortLimit, b, NOW), expected, name);
    assert.deepEqual(scoreOpportunity(shortLimit, b, NOW, { exitPolicy: { kind: "SINGLE" } }), expected, `${name} explicit SINGLE`);
    assert.equal(JSON.stringify(scoreOpportunity(shortLimit, b, NOW)), JSON.stringify(expected), `${name} key order`);
  }
});

test("TP1 then breakeven: half banked at 1R, the rest out flat", () => {
  const b = bars([FLAT, FILL, TP1, [3630, 3650, 3629, 3648]]);
  const m = scoreManaged(shortLimit, b, NOW);
  assert.ok(m);
  assert.equal(m.managed_exit_reason, "TP1+BREAKEVEN");
  const expected = 0.5 * 1 + 0.5 * 0 - (0.5 * legCost(3628) + 0.5 * legCost(3646)) / RISK;
  assert.ok(close(m.managed_r!, expected), `${m.managed_r} vs ${expected}`);
  const full = scoreOpportunity(shortLimit, b, NOW, { exitPolicy: { kind: "PARTIAL_BREAKEVEN" } });
  assert.equal(full?.status, "WON");
  assert.equal(full?.exit_price, 3646);
});

test("TP1 then TP2: both legs at their targets, costs charged on each leg", () => {
  const b = bars([FLAT, FILL, TP1, [3630, 3632, 3615, 3618]]);
  const m = scoreManaged(shortLimit, b, NOW);
  assert.equal(m?.managed_exit_reason, "TP1+TAKE_PROFIT");
  const gross = 0.5 * 1 + 0.5 * (29 / 18);
  const cost = (0.5 * legCost(3628) + 0.5 * legCost(3617)) / RISK;
  assert.ok(close(m!.managed_r!, gross - cost), `${m!.managed_r}`);
  const single = scoreOpportunity(shortLimit, b, NOW)!;
  assert.ok(m!.managed_r! < single.r_multiple!, "a straight run to TP2 pays less when half is closed at TP1");
});

test("stop before TP1 is the full -1R loss, same as the single exit", () => {
  const b = bars([FLAT, FILL, [3645, 3670, 3644, 3669]]);
  const m = scoreManaged(shortLimit, b, NOW);
  const s = scoreOpportunity(shortLimit, b, NOW)!;
  assert.deepEqual(m, { managed_r: s.r_multiple, managed_exit_reason: "STOP_INTRABAR" });
});

test("gaps: through the stop exits at the open; through TP1 banks the open; through breakeven exits at the open", () => {
  const stopGap = bars([FLAT, FILL, [3680, 3690, 3675, 3685]]);
  assert.deepEqual(scoreManaged(shortLimit, stopGap, NOW), { managed_r: scoreOpportunity(shortLimit, stopGap, NOW)!.r_multiple, managed_exit_reason: "STOP_INTRABAR" });

  // Opens at 3625, beyond TP1: half closes at the better open price, the rest later at TP2.
  const tp1Gap = bars([FLAT, FILL, [3625, 3626, 3620, 3622], [3622, 3623, 3610, 3612]]);
  const g = scoreOpportunity(shortLimit, tp1Gap, NOW, { exitPolicy: { kind: "PARTIAL_BREAKEVEN" } })!;
  assert.equal(g.exit_reason, "TP1+TAKE_PROFIT");
  assert.ok(close(g.gross_r!, 0.5 * (21 / 18) + 0.5 * (29 / 18)), `${g.gross_r}`);

  // After TP1 the market gaps above the entry: the remainder exits at the 3655 open, below breakeven.
  const beGap = bars([FLAT, FILL, TP1, [3655, 3660, 3650, 3655]]);
  const e = scoreOpportunity(shortLimit, beGap, NOW, { exitPolicy: { kind: "PARTIAL_BREAKEVEN" } })!;
  assert.equal(e.exit_reason, "TP1+BREAKEVEN");
  assert.equal(e.exit_price, 3655);
  assert.ok(close(e.gross_r!, 0.5 * 1 + 0.5 * (-9 / 18)), `${e.gross_r}`);
});

test("same bar touches TP1 and the original stop: the stop wins (conservative)", () => {
  const b = bars([FLAT, FILL, [3645, 3670, 3620, 3640]]);
  const m = scoreManaged(shortLimit, b, NOW);
  assert.equal(m?.managed_exit_reason, "STOP_INTRABAR");
  assert.equal(m?.managed_r, scoreOpportunity(shortLimit, b, NOW)!.r_multiple);
});

test("same bar reaches TP1 and touches the entry again: the rest is stopped at breakeven", () => {
  const b = bars([FLAT, FILL, [3645, 3646, 3627, 3630], [3630, 3631, 3600, 3605]]);
  assert.equal(scoreManaged(shortLimit, b, NOW)?.managed_exit_reason, "TP1+BREAKEVEN");
});

test("a limit fill bar cannot also bank TP1 (order within the bar unknown)", () => {
  const b = bars([FLAT, [3640, 3647, 3625, 3630], [3630, 3650, 3629, 3648]]);
  // TP1 was never proven, so the managed trade is the single trade: stopped later or still open.
  const m = scoreManaged(shortLimit, b, new Date(T0 + 4 * STEP));
  assert.equal(m, null, "no partial on the fill bar; the trade is still open");
});

test("without a usable TP1 the managed score equals the single score", () => {
  const noTp1: ScoreInput = { ...shortLimit, take_profit_json: { tp: 3617 } };
  const b = bars([FLAT, FILL, TP1, [3630, 3650, 3629, 3648], [3648, 3670, 3647, 3668]]);
  const s = scoreOpportunity(noTp1, b, NOW)!;
  assert.deepEqual(scoreManaged(noTp1, b, NOW), { managed_r: s.r_multiple, managed_exit_reason: s.exit_reason });
  // A TP1 beyond the final target is ignored too.
  const wrongSide: ScoreInput = { ...shortLimit, take_profit_json: { tp: 3617, tp1: 3610 } };
  assert.deepEqual(scoreManaged(wrongSide, b, NOW), { managed_r: s.r_multiple, managed_exit_reason: s.exit_reason });
});

test("engine: custom fraction, partial leg recorded, invalid fraction rejected", () => {
  const t = (i: number) => new Date(Date.parse("2026-01-01T00:00:00Z") + i * 3_600_000).toISOString();
  const series: Bar[] = [
    { t: t(0), o: 100, h: 100.2, l: 99.8, c: 100, v: 1 },
    { t: t(1), o: 100, h: 101.1, l: 99.9, c: 101, v: 1 }, // market fill at 100, TP1 101 touched
    { t: t(2), o: 101, h: 101.2, l: 99.9, c: 100, v: 1 }, // back to the entry: breakeven
  ];
  const sig: Signal = { side: "LONG", entryType: "MARKET", entry: 100, stop: 99, takeProfit: 102, takeProfit1: 101 };
  const run = (fraction: number) => runBacktest({
    symbol: "X", timeframe: "1h", bars: series, strategy: (c) => (c.index === 0 ? sig : null),
    config: { warmupBars: 0, stopMode: "INTRABAR", exitPolicy: { kind: "PARTIAL_BREAKEVEN", fraction } },
  });
  const tr = run(0.3).trades[0];
  assert.equal(tr.exitReason, "BREAKEVEN");
  assert.deepEqual(tr.partialExit, { fraction: 0.3, index: 1, time: t(1), price: 101 });
  assert.ok(close(tr.grossR, 0.3));
  assert.equal(tr.outcome, "WON");
  assert.throws(() => run(1), RangeError);
});

test("compareExitPolicies scores both ways and summarises", () => {
  const b = bars([FLAT, FILL, TP1, [3630, 3650, 3629, 3648], [3648, 3670, 3647, 3668]]);
  const c = compareExitPolicies([{ ...shortLimit, id: "a" }], b, NOW);
  assert.equal(c.rows.length, 1);
  // Single exit: TP1 is not the target, price returns and stops out at -1R. Managed: TP1 then breakeven.
  assert.equal(c.rows[0].single_exit, "STOP_INTRABAR");
  assert.equal(c.rows[0].managed_exit, "TP1+BREAKEVEN");
  assert.ok(c.managed.meanR! > c.single.meanR!);
  assert.equal(c.tp1Hits, 1);
  assert.ok(comparisonMarkdown("t", c).includes("| Single (published) | 1 |"));
});
