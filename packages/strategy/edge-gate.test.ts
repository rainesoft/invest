import { test } from "node:test";
import assert from "node:assert/strict";
import { edgeDecision, MIN_TRADES } from "./edge-gate.ts";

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
