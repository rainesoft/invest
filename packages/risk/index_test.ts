import assert from "node:assert/strict";
import {
  dailyPnL,
  exposureByCorrelationGroup,
  nextTrailLevel,
  shouldTightenTrail,
  sizeByVol,
  sizeWithRiskCaps,
  totalOpenRisk,
  trailStop,
  weeklyPnL,
} from "./index.ts";

Deno.test("sizeByVol", () => {
  assert.equal(sizeByVol(10000, 50, 0.01), 2); // $100 risk / $50 per unit
  assert.equal(sizeByVol(10000, 0), 0);
  assert.equal(sizeByVol(10000, -1), 0);
});

Deno.test("sizeWithRiskCaps respects day/week budgets and max volume", () => {
  assert.equal(sizeWithRiskCaps(10000, 50, 0, 0), 2);
  // Day budget 2% = $200, already $180 used => $20 left => 0 units
  assert.equal(sizeWithRiskCaps(10000, 50, 180, 0), 0);
  // Week budget 5% = $500, $450 used => $50 => 1 unit
  assert.equal(sizeWithRiskCaps(10000, 50, 0, 450), 1);
  assert.equal(sizeWithRiskCaps(100000, 50, 0, 0, 0.01, 0.02, 0.05, 3), 3);
  assert.equal(sizeWithRiskCaps(10000, 0, 0, 0), 0);
});

Deno.test("dailyPnL / weeklyPnL bucket by UTC day and week", () => {
  const ref = new Date("2026-10-14T12:00:00Z"); // Wednesday
  const trades = [
    { pnl: 10, closedAt: "2026-10-14T01:00:00Z" },
    { pnl: -4, closedAt: "2026-10-14T23:59:00Z" },
    { pnl: 100, closedAt: "2026-10-13T23:59:00Z" }, // previous day, same week
    { pnl: 1000, closedAt: "2026-10-10T12:00:00Z" }, // previous week (Saturday)
  ];
  assert.equal(dailyPnL(trades, ref), 6);
  assert.equal(weeklyPnL(trades, ref), 106);
});

Deno.test("exposureByCorrelationGroup sums qty*price per group", () => {
  assert.deepEqual(
    exposureByCorrelationGroup([
      { group: "USD", qty: 2, price: 10 },
      { group: "USD", qty: 1, price: 5 },
      { group: "ENERGY", qty: 3, price: 1 },
    ]),
    { USD: 25, ENERGY: 3 },
  );
});

Deno.test("totalOpenRisk ignores stops already in profit", () => {
  assert.equal(
    totalOpenRisk([
      { side: "LONG", qty: 2, entry: 100, stop: 95 }, // 10
      { side: "SHORT", qty: 1, entry: 50, stop: 53 }, // 3
      { side: "LONG", qty: 1, entry: 100, stop: 105 }, // trailed into profit => 0
    ]),
    13,
  );
});

Deno.test("trailing stop helpers", () => {
  assert.equal(nextTrailLevel(1.2, 0), 1);
  assert.equal(nextTrailLevel(1.2, 1), null);
  assert.equal(nextTrailLevel(0.4, 0), null);
  assert.equal(shouldTightenTrail(0.6, 0), true);
  assert.equal(shouldTightenTrail(0.6, 0.5), false);
  assert.equal(trailStop(100, 98, 1.5, "LONG"), 102);
  assert.equal(trailStop(100, 102, 1.5, "SHORT"), 98);
  assert.equal(trailStop(100, 98, 0.5, "LONG"), 100);
});
