import { test } from "node:test";
import assert from "node:assert/strict";
import { edgeDecision, fetchSegmentStats, MIN_TRADES } from "./edge-gate.ts";

test("too few trades: publish on probation", () => {
  const d = edgeDecision({ trades: MIN_TRADES - 1, expectancy_r: -0.9, t_stat: -5 });
  assert.equal(d.verdict, "PROBATION");
  assert.equal(d.publish, true);
  assert.equal(edgeDecision(null).verdict, "PROBATION");
});

test("reliably negative after costs: shadow", () => {
  const d = edgeDecision({ trades: 40, expectancy_r: -0.2, t_stat: -1.4 });
  assert.equal(d.verdict, "SHADOW");
  assert.equal(d.publish, false);
  assert.match(d.reason, /-0\.20R over 40 trades/);
});

test("slightly negative but within noise: keep publishing", () => {
  assert.equal(edgeDecision({ trades: 40, expectancy_r: -0.05, t_stat: -0.4 }).verdict, "PUBLISH");
});

test("positive with t >= 2: proven", () => {
  const d = edgeDecision({ trades: 120, expectancy_r: 0.25, t_stat: 2.6 });
  assert.equal(d.verdict, "PROVEN");
  assert.equal(d.publish, true);
});

test("evidence mode publishes only proven segments", async () => {
  const { publishDecision, publishModeFrom } = await import("./edge-gate.ts");
  assert.equal(publishModeFrom(undefined), "EVIDENCE");
  assert.equal(publishModeFrom(" Probation "), "PROBATION");
  assert.equal(publishDecision(null).publish, false);
  assert.match(publishDecision(null).reason, /Shadow until proven: 0 scored trades/);
  assert.equal(publishDecision({ trades: 40, expectancy_r: 0.05, t_stat: 0.6 }).publish, false);
  const proven = publishDecision({ trades: 120, expectancy_r: 0.25, t_stat: 2.6 });
  assert.equal(proven.publish, true);
  assert.equal(proven.label, "");
});

test("probation mode publishes untested segments with an UNPROVEN label", async () => {
  const { publishDecision } = await import("./edge-gate.ts");
  const d = publishDecision(null, "PROBATION");
  assert.equal(d.publish, true);
  assert.equal(d.label, "[UNPROVEN] ");
  const bad = publishDecision({ trades: 40, expectancy_r: -0.2, t_stat: -1.4 }, "PROBATION");
  assert.equal(bad.publish, false);
  assert.equal(bad.label, "");
});

test("agent segments need the full go-live gate, not 30 trades", async () => {
  const { publishDecision, GO_LIVE_TRADES } = await import("./edge-gate.ts");
  const seg = { source: "agent-day", symbol: "XAUUSD", timeframe: "30m" };
  // PROVEN by edgeDecision (30+ trades, t >= 2) is no longer enough.
  const proven60 = publishDecision({ trades: 60, expectancy_r: 0.3, t_stat: 2.5 }, "EVIDENCE", seg);
  assert.equal(proven60.verdict, "PROVEN");
  assert.equal(proven60.publish, false);
  assert.match(proven60.reason, /needs 100\+ with expectancy >= 0.1R and t >= 2/);
  // Enough trades and t, but expectancy below 0.10R.
  assert.equal(publishDecision({ trades: 300, expectancy_r: 0.08, t_stat: 2.4 }, "EVIDENCE", seg).publish, false);
  // Passes all three.
  const pass = publishDecision({ trades: GO_LIVE_TRADES, expectancy_r: 0.12, t_stat: 2.1 }, "EVIDENCE", seg);
  assert.equal(pass.publish, true);
  assert.equal(pass.label, "");
  // No segment given (agent-day, agent-swing, agent-news call it this way): same strict policy.
  assert.equal(publishDecision({ trades: 60, expectancy_r: 0.3, t_stat: 2.5 }).publish, false);
  // News fast path and a rule-donchian row on another timeframe are agent policy too.
  assert.equal(publishDecision(null, "EVIDENCE", { source: "agent-news", symbol: "XAUUSD", timeframe: "30m" }).publish, false);
  assert.equal(publishDecision(null, "EVIDENCE", { source: "rule-donchian", symbol: "XAUUSD", timeframe: "30m" }).publish, false);
});

test("daily trend rule publishes on backtest-qualified symbols until the live record turns it off", async () => {
  const { publishDecision, publishPolicyFor, RULE_TREND_SYMBOLS, RULE_LIVE_REVIEW_TRADES } = await import("./edge-gate.ts");
  const gold = { source: "rule-donchian", symbol: "XAUUSD", timeframe: "1d" };
  assert.ok(RULE_TREND_SYMBOLS.includes("XAUUSD"));
  assert.equal(publishPolicyFor(gold), "RULE_TREND");
  assert.equal(publishPolicyFor({ ...gold, timeframe: "1D" }), "RULE_TREND");
  assert.equal(publishPolicyFor({ source: "agent-swing", symbol: "XAUUSD", timeframe: "1d" }), "AGENT");

  // No live record yet: publishes on the backtest.
  const first = publishDecision(null, "EVIDENCE", gold);
  assert.equal(first.publish, true);
  assert.equal(first.label, "");
  assert.match(first.reason, /Backtest-qualified daily trend rule on XAUUSD/);
  // Negative but under the review count: keeps publishing.
  assert.equal(publishDecision({ trades: RULE_LIVE_REVIEW_TRADES - 1, expectancy_r: -0.4, t_stat: -0.8 }, "EVIDENCE", gold).publish, true);
  // Negative after the review count: off.
  const off = publishDecision({ trades: RULE_LIVE_REVIEW_TRADES, expectancy_r: -0.05, t_stat: -0.2 }, "EVIDENCE", gold);
  assert.equal(off.publish, false);
  assert.match(off.reason, /Live record turned this rule off: -0.05R per trade over 20 live trades/);
  // Positive live record: publishes.
  assert.equal(publishDecision({ trades: 25, expectancy_r: 0.3, t_stat: 1.1 }, "EVIDENCE", gold).publish, true);
  // Probation mode follows the same rule on a qualified symbol (no UNPROVEN label).
  assert.equal(publishDecision(null, "PROBATION", gold).label, "");
});

test("daily trend rule on a symbol that is not backtest-qualified needs the go-live gate", async () => {
  const { publishDecision } = await import("./edge-gate.ts");
  const silver = { source: "rule-donchian", symbol: "XAGUSD", timeframe: "1d" };
  assert.equal(publishDecision(null, "EVIDENCE", silver).publish, false);
  assert.equal(publishDecision({ trades: 40, expectancy_r: 0.5, t_stat: 2.5 }, "EVIDENCE", silver).publish, false);
  assert.equal(publishDecision({ trades: 120, expectancy_r: 0.2, t_stat: 2.2 }, "EVIDENCE", silver).publish, true);
});

test("SIGNAL_PUBLISH_MODE=off shadows everything, including the rule", async () => {
  const { publishDecision, publishModeFrom } = await import("./edge-gate.ts");
  assert.equal(publishModeFrom("off"), "OFF");
  assert.equal(publishModeFrom("SHADOW"), "OFF");
  assert.equal(publishModeFrom("evidence"), "EVIDENCE");
  assert.equal(publishModeFrom("nonsense"), "EVIDENCE");
  const gold = { source: "rule-donchian", symbol: "XAUUSD", timeframe: "1d" };
  const d = publishDecision(null, "OFF", gold);
  assert.equal(d.publish, false);
  assert.match(d.reason, /Publishing is off/);
  assert.equal(publishDecision({ trades: 500, expectancy_r: 0.4, t_stat: 5 }, "OFF").publish, false);
});

/** Minimal stand-in for supabase.from(...).select(...).eq(...) chains. */
function fakeSupabase(result: { data: any; error: any }) {
  const q: any = { select: () => q, eq: () => q, then: (ok: any, bad: any) => Promise.resolve(result).then(ok, bad) };
  return { from: () => q };
}
const SEG = { source: "rule-donchian", symbol: "XAUUSD", timeframe: "1d", side: "LONG" };

test("fetchSegmentStats: no rows is null, a failed read throws (so rule-signals can fail closed)", async () => {
  assert.equal(await fetchSegmentStats(fakeSupabase({ data: [], error: null }), SEG), null);
  await assert.rejects(fetchSegmentStats(fakeSupabase({ data: null, error: { message: "timeout" } }), SEG), /read failed: timeout/);
  const s = await fetchSegmentStats(fakeSupabase({ data: [{ trades: 4, expectancy_r: 0.5, stddev_r: 1 }], error: null }), SEG);
  assert.equal(s?.trades, 4);
});
