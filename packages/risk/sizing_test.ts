import assert from "node:assert/strict";
import { isRiskWithinCap, roundLots, splitLegs, stepDecimals, validateStopLoss } from "./sizing.ts";

Deno.test("stepDecimals", () => {
  assert.equal(stepDecimals(0.01), 2);
  assert.equal(stepDecimals(0.1), 1);
  assert.equal(stepDecimals(1), 0);
  assert.equal(stepDecimals(0.001), 3);
  assert.equal(stepDecimals(1e-7), 7);
  assert.throws(() => stepDecimals(0));
  assert.throws(() => stepDecimals(NaN));
});

Deno.test("roundLots floors with integer step math (no float artefacts)", () => {
  // Math.floor(0.58 / 0.01) * 0.01 === 0.5700000000000001 -- the bug being fixed.
  assert.equal(roundLots(0.58, 0.01), 0.58);
  assert.equal(roundLots(0.57, 0.01), 0.57);
  assert.equal(roundLots(0.29, 0.01), 0.29);
  assert.equal(roundLots(1.15, 0.01), 1.15);
  assert.equal(roundLots(0.019999, 0.01), 0.01);
  assert.equal(roundLots(0.0099, 0.01), 0);
  assert.equal(roundLots(0.35, 0.1), 0.3);
  assert.equal(roundLots(2.7, 1), 2);
  for (let i = 1; i <= 500; i++) {
    const v = i / 100;
    const r = roundLots(v, 0.01);
    assert.equal(r, Number(v.toFixed(2)), `floor ${v}`);
    assert.ok((String(r).split(".")[1]?.length ?? 0) <= 2, `decimals of ${r}`);
  }
});

Deno.test("roundLots round/ceil modes", () => {
  assert.equal(roundLots(0.7 * 0.29, 0.01, "round"), 0.2);
  assert.equal(roundLots(0.7 * 0.58, 0.01, "round"), 0.41);
  assert.equal(roundLots(0.071, 0.01, "ceil"), 0.08);
  assert.equal(roundLots(0.07, 0.01, "ceil"), 0.07);
  assert.equal(roundLots(0.42, 0.01, "round"), 0.42);
});

Deno.test("roundLots returns 0 for non-finite or non-positive volume", () => {
  assert.equal(roundLots(NaN, 0.01), 0);
  assert.equal(roundLots(Infinity, 0.01), 0);
  assert.equal(roundLots(-1, 0.01), 0);
  assert.equal(roundLots(0, 0.01), 0);
});

Deno.test("validateStopLoss accepts stops on the loss side", () => {
  const long = validateStopLoss("LONG", 100, 99);
  assert.equal(long.valid, true);
  if (long.valid) assert.equal(long.riskDistance, 1);
  assert.equal(validateStopLoss("BUY", 1.1, 1.09).valid, true);
  assert.equal(validateStopLoss("SHORT", 100, 101).valid, true);
  assert.equal(validateStopLoss("sell", "2000.5", "2010").valid, true);
});

Deno.test("validateStopLoss rejects missing, non-finite, non-positive or wrong-side stops", () => {
  const bad: Array<[unknown, unknown, unknown]> = [
    ["LONG", 100, undefined],
    ["LONG", 100, null],
    ["LONG", 100, NaN],
    ["LONG", 100, 0],
    ["LONG", 100, -5],
    ["LONG", undefined, 99],
    ["LONG", 0, 99],
    ["LONG", Infinity, 99],
    ["LONG", 100, 101], // stop above entry for a long
    ["LONG", 100, 100], // zero risk
    ["SHORT", 100, 99], // stop below entry for a short
    ["NONE", 100, 99],
    ["LONG", "abc", 99],
    ["LONG", 100, ""],
  ];
  for (const [side, entry, stop] of bad) {
    assert.equal(validateStopLoss(side, entry, stop).valid, false, `${side} ${entry} ${stop}`);
  }
});

Deno.test("isRiskWithinCap never passes NaN/Infinity", () => {
  assert.equal(isRiskWithinCap(10, 30), true);
  assert.equal(isRiskWithinCap(30, 30), true);
  assert.equal(isRiskWithinCap(31, 30), false);
  assert.equal(isRiskWithinCap(NaN, 30), false);
  assert.equal(isRiskWithinCap(Infinity, 30), false);
  assert.equal(isRiskWithinCap(10, NaN), false);
});

Deno.test("splitLegs keeps whole steps and Leg A >= Leg B", () => {
  assert.deepEqual(splitLegs(0.01, 0.01), { legA: 0.01, legB: 0 });
  assert.deepEqual(splitLegs(0.02, 0.01), { legA: 0.01, legB: 0.01 });
  assert.deepEqual(splitLegs(0.03, 0.01), { legA: 0.02, legB: 0.01 });
  assert.deepEqual(splitLegs(0.1, 0.01), { legA: 0.07, legB: 0.03 });
  assert.deepEqual(splitLegs(0.58, 0.01), { legA: 0.41, legB: 0.17 });
  assert.deepEqual(splitLegs(0.58, 0.01, false), { legA: 0.58, legB: 0 });
  assert.deepEqual(splitLegs(0, 0.01), { legA: 0, legB: 0 });
  for (let i = 1; i <= 300; i++) {
    const v = i / 100;
    const { legA, legB } = splitLegs(v, 0.01);
    assert.equal(Number((legA + legB).toFixed(2)), Number(v.toFixed(2)), `sum ${v}`);
    assert.ok(legA >= legB);
    assert.ok((String(legA).split(".")[1]?.length ?? 0) <= 2);
    assert.ok((String(legB).split(".")[1]?.length ?? 0) <= 2);
  }
});
