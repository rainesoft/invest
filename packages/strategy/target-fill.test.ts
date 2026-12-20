// Runs under Node >= 22.18 (`node --test packages/strategy/*.test.ts`) and Deno (`deno test`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { fillMissingTargets } from "./target-fill.ts";

test("valid structural targets are kept even when they give little R:R", () => {
  // Long, risk 10, TP2 only 0.6R away: must stay so the R:R filter rejects it.
  const r = fillMissingTargets({ side: "LONG", entry: 100, stop: 90, tp1: 103, tp2: 106, tp3: 108, minTp1Distance: 8 });
  assert.deepEqual(r, { tp1: 103, tp2: 106, tp3: 108, filled: [] });
});

test("missing targets are filled from the risk distance", () => {
  const r = fillMissingTargets({ side: "LONG", entry: 100, stop: 90, minTp1Distance: 9 });
  assert.deepEqual(r, { tp1: 109, tp2: 119, tp3: 134, filled: ["tp1", "tp2", "tp3"] });
  const s = fillMissingTargets({ side: "SHORT", entry: 100, stop: 110, tp1: 95, tp2: null, tp3: undefined });
  assert.deepEqual(s, { tp1: 95, tp2: 85, tp3: 70, filled: ["tp2", "tp3"] });
});

test("targets on the wrong side or out of order are replaced", () => {
  // Short with TP1 above entry.
  const a = fillMissingTargets({ side: "SHORT", entry: 100, stop: 110, tp1: 101, tp2: 80, tp3: 70 });
  assert.deepEqual(a, { tp1: 92, tp2: 80, tp3: 70, filled: ["tp1"] });
  // Long with TP2 not beyond TP1 and TP3 not beyond the new TP2.
  const b = fillMissingTargets({ side: "LONG", entry: 100, stop: 95, tp1: 104, tp2: 104, tp3: 108 });
  assert.deepEqual(b, { tp1: 104, tp2: 109, tp3: 116.5, filled: ["tp2", "tp3"] });
  // Zero or NaN counts as missing.
  const c = fillMissingTargets({ side: "LONG", entry: 100, stop: 95, tp1: 0, tp2: Number.NaN, tp3: 120 });
  assert.deepEqual(c, { tp1: 104, tp2: 109, tp3: 120, filled: ["tp1", "tp2"] });
});

test("no risk distance leaves the targets alone", () => {
  assert.deepEqual(fillMissingTargets({ side: "LONG", entry: 100, stop: 100, tp1: 99 }), { tp1: 99, tp2: null, tp3: null, filled: [] });
});
