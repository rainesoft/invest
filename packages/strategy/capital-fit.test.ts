import { test } from "node:test";
import assert from "node:assert/strict";
import { capitalFit, capitalFitNote, pointValueUsd } from "./capital-fit.ts";

test("GBPJPY 27 Dec: 5.171 stop risks $24.97 at 0.01 lot, needs about $1,249 at 2%", () => {
  const f = capitalFit("GBPJPY", 207.056, 212.227, 644.02, 0.02);
  assert.equal(f.risk_usd_min_lot, 24.97);
  assert.equal(f.owner_cap_usd, 12.88);
  assert.equal(f.owner_fits, false);
  assert.equal(f.min_account_usd, 1249);
});

test("USDCHF profit is converted from CHF", () => {
  assert.ok(Math.abs(pointValueUsd("USDCHF", 0.86273) - 100000 / 0.86273) < 1e-6);
  const f = capitalFit("USDCHF", 0.86273, 0.84379, 644.02, 0.02);
  assert.ok(Math.abs(f.risk_usd_min_lot - 21.95) < 0.02);
  assert.equal(f.owner_fits, false);
});

test("a tight stop fits the owner's account", () => {
  const f = capitalFit("EURUSD", 1.1000, 1.0950, 644.02, 0.02); // 50 pips = $5 at 0.01 lot
  assert.equal(f.risk_usd_min_lot, 5);
  assert.equal(f.owner_fits, true);
  assert.equal(f.min_account_usd, 250);
});

test("side does not matter and a zero risk % falls back to 2%", () => {
  const a = capitalFit("XAUUSD", 4500, 4480, 1000, 0);
  const b = capitalFit("XAUUSD", 4480, 4500, 1000, 0);
  assert.deepEqual(a, b);
  assert.equal(a.risk_pct, 0.02);
  assert.equal(a.risk_usd_min_lot, 20);
  assert.equal(a.min_account_usd, 1000);
});

test("the note reads as one sentence", () => {
  assert.equal(capitalFitNote(capitalFit("GBPJPY", 207.056, 212.227, 644.02, 0.02)),
    "Needs an account of about $1,249 at 2% risk (0.01 lot risks $24.97).");
});
