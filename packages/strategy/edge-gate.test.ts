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
