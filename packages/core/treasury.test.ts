import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTreasuryStatus, treasuryAllowsTrading, withBrokerMargin } from "./treasury.ts";

test("parses object, JSON string and double-encoded string values", () => {
  const obj = { is_solvent: false, solvency_ratio: 0.8 };
  assert.deepEqual(parseTreasuryStatus(obj), obj);
  assert.deepEqual(parseTreasuryStatus(JSON.stringify(obj)), obj);
  assert.deepEqual(parseTreasuryStatus(JSON.stringify(JSON.stringify(obj))), obj);
  assert.deepEqual(parseTreasuryStatus("not json"), {});
  assert.deepEqual(parseTreasuryStatus(null), {});
});

test("a broker heartbeat keeps the solvency verdict", () => {
  const prev = JSON.stringify({ is_solvent: false, solvency_ratio: 0.7, free_margin: 100 });
  const next = withBrokerMargin(prev, 250, "2026-12-20T12:00:00Z");
  assert.equal(next.is_solvent, false);
  assert.equal(next.solvency_ratio, 0.7);
  assert.equal(next.free_margin, 250);
});

test("trading is allowed only on an explicit solvent verdict", () => {
  assert.equal(treasuryAllowsTrading({ is_solvent: true, solvency_ratio: 2 }), true);
  assert.equal(treasuryAllowsTrading(JSON.stringify({ is_solvent: true, solvency_ratio: 2 })), true);
  assert.equal(treasuryAllowsTrading({ is_solvent: false, solvency_ratio: 2 }), false);
  assert.equal(treasuryAllowsTrading({ is_solvent: true, solvency_ratio: 0.9 }), false);
  assert.equal(treasuryAllowsTrading({ free_margin: 100 }), false, "no verdict yet");
  assert.equal(treasuryAllowsTrading(null), false);
});
