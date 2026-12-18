// Tests for the checks on managed-analyst assessments.
import { test } from "node:test";
import assert from "node:assert/strict";
import { barStart, checkAssessment, clampConfidence } from "./analyst-proposal.ts";

const market = { current_price: 2000, atr_14: 10 };

test("NO_TRADE is always stored, with confidence clamped", () => {
  const r = checkAssessment({ decision: "NO_TRADE", confidence: 120 }, market);
  assert.deepEqual(r, { ok: true, error: null, confidence: 95, rr: null });
});

test("a valid LONG passes and reports reward to risk", () => {
  const r = checkAssessment(
    { decision: "TRADE", direction: "LONG", entry_price: 1995, stop_loss: 1985, take_profit_1: 2005, take_profit_2: 2015, confidence: 72 },
    market,
  );
  assert.equal(r.ok, true);
  assert.equal(r.rr, 2);
});

test("levels on the wrong side are refused", () => {
  const r = checkAssessment(
    { decision: "TRADE", direction: "SHORT", entry_price: 2000, stop_loss: 1990, take_profit_2: 1980, confidence: 70 },
    market,
  );
  assert.equal(r.ok, false);
  assert.match(r.error!, /SHORT stop_loss/);
});

test("reward to risk below the minimum is refused", () => {
  const r = checkAssessment(
    { decision: "TRADE", direction: "LONG", entry_price: 2000, stop_loss: 1990, take_profit_2: 2010, confidence: 70 },
    market,
  );
  assert.equal(r.ok, false);
  assert.equal(r.rr, 1);
});

test("an entry far from the current price is refused", () => {
  const r = checkAssessment(
    { decision: "TRADE", direction: "LONG", entry_price: 1950, stop_loss: 1940, take_profit_2: 1980, confidence: 70 },
    market,
  );
  assert.equal(r.ok, false);
  assert.match(r.error!, /5\.0 ATR/);
});

test("a TRADE without a direction is refused", () => {
  const r = checkAssessment({ decision: "TRADE", direction: null, confidence: 70 }, market);
  assert.equal(r.ok, false);
});

test("clampConfidence handles junk and rounds", () => {
  assert.equal(clampConfidence("abc"), 0);
  assert.equal(clampConfidence(-5), 0);
  assert.equal(clampConfidence(71.26), 71.3);
});

test("barStart floors to the bar boundary", () => {
  assert.equal(barStart(new Date("2026-12-14T10:47:13Z"), 30 * 60_000).toISOString(), "2026-12-14T10:30:00.000Z");
});

test("a TRADE below the minimum confidence is refused", () => {
  const r = checkAssessment(
    { decision: "TRADE", direction: "SHORT", entry_price: 2005, stop_loss: 2015, take_profit_2: 1980, confidence: 52 },
    market,
  );
  assert.equal(r.ok, false);
  assert.match(r.error!, /below 55/);
});
