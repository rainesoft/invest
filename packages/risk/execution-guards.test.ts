import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CONTRACT_SIZES, MAX_OPEN_RISK_PCT, cappedRiskPct, dailyLossDecision, executionRewardRisk, invalidRiskSettings,
  manualClaimDecision, maxTradeRiskUsd, openRiskCheck, pointValueUsd, riskBasisStop, sizePosition, sizingCapital, sumOpenRisk,
} from "./execution-guards.ts";

test("sizingCapital: live sizes from min(stored, equity); unknown equity means no trade", () => {
  assert.equal(sizingCapital(5000, 613, true), 613);
  assert.equal(sizingCapital(500, 613, true), 500);
  assert.equal(sizingCapital(5000, null, true), null);
  assert.equal(sizingCapital(5000, 0, true), null);
  assert.equal(sizingCapital(5000, null, false), 5000); // paper
  assert.equal(sizingCapital(null, 613, true), null);
  assert.equal(sizingCapital("abc", 613, true), null);
});

test("invalidRiskSettings: missing or out-of-range risk fails closed", () => {
  assert.equal(invalidRiskSettings({ risk_per_trade_pct: 0.01 }), null);
  assert.match(invalidRiskSettings({})!, /missing/);
  assert.match(invalidRiskSettings({ risk_per_trade_pct: 0 })!, /missing/);
  assert.match(invalidRiskSettings({ risk_per_trade_pct: 0.5 })!, /20%/);
});

test("cappedRiskPct: house money can lower risk but never raise it", () => {
  assert.equal(cappedRiskPct(0.01, 0.03, true), 0.01);
  assert.equal(cappedRiskPct(0.02, 0.01, true), 0.01);
  assert.equal(cappedRiskPct(0.01, 0.03, false), 0.01);
  assert.equal(cappedRiskPct(0.01, undefined, true), 0.01);
});

test("maxTradeRiskUsd: the user's risk, never above 3%", () => {
  assert.equal(maxTradeRiskUsd(1000, 0.01), 10);
  assert.equal(maxTradeRiskUsd(1000, 0.2), 30);
});

test("dailyLossDecision uses equity and never skips when the start is null", () => {
  assert.deepEqual(dailyLossDecision(980, 1000, 0.05), { action: "allow" });
  assert.equal(dailyLossDecision(940, 1000, 0.05).action, "block");
  assert.deepEqual(dailyLossDecision(613, null, 0.05), { action: "initialise", startingEquity: 613 });
  assert.deepEqual(dailyLossDecision(613, undefined, 0.05), { action: "initialise", startingEquity: 613 });
  assert.equal(dailyLossDecision(null, 1000, 0.05).action, "block");
  assert.equal(dailyLossDecision(613, 0, 0.05).action, "block");
  assert.equal(dailyLossDecision(949, 1000, undefined).action, "block"); // default 5%
});

test("sumOpenRisk counts active legs only, per user and live-only when asked", () => {
  const legs = [
    { user_id: "a", status: "OPEN", risk_amount: 10 },
    { user_id: "a", status: "PAPER_OPEN", risk_amount: 5 },
    { user_id: "b", status: "VPS_PENDING", risk_amount: "7" },
    { user_id: "a", status: "LOST", risk_amount: 100 },
    { user_id: "a", status: "PROCESSING", risk_amount: null },
  ];
  assert.equal(sumOpenRisk(legs), 22);
  assert.equal(sumOpenRisk(legs, { userId: "a" }), 15);
  assert.equal(sumOpenRisk(legs, { liveOnly: true }), 17);
  assert.equal(sumOpenRisk(legs, { userId: "a", liveOnly: true }), 10);
});

test("openRiskCheck caps open + new risk at 6% of equity", () => {
  assert.equal(MAX_OPEN_RISK_PCT, 0.06);
  assert.equal(openRiskCheck(30, 6, 613).ok, true); // 36 <= 36.78
  const r = openRiskCheck(32, 6, 613);
  assert.equal(r.ok, false);
  assert.match((r as any).reason, /6% of equity/);
  assert.equal(openRiskCheck(0, 1, 0).ok, false);
  assert.equal(openRiskCheck(NaN, 1, 613).ok, false);
});

test("pointValueUsd converts CHF, CAD and JPY quotes to dollars", () => {
  assert.equal(pointValueUsd("EURUSD", 1.1, 150), 100000);
  assert.equal(pointValueUsd("USDCHF", 0.8, 150), 125000);
  assert.ok(Math.abs(pointValueUsd("USDCAD", 1.25, 150)! - 80000) < 1e-6);
  assert.ok(Math.abs(pointValueUsd("USDJPY", 150, 150)! - 666.6667) < 1e-3);
  assert.ok(Math.abs(pointValueUsd("CADJPY", 110, 150)! - 666.6667) < 1e-3); // by USDJPY, not CADJPY
  assert.ok(Math.abs(pointValueUsd("JP225", 40000, 160)! - 0.625) < 1e-9);
  assert.equal(pointValueUsd("XAUUSD", 2600, 150), 100);
  assert.equal(pointValueUsd("USDCHF", 0, 150), null);
  assert.equal(pointValueUsd("EURJPY", 160, null), null);
  assert.equal(CONTRACT_SIZES.CADJPY, 100000);
});

test("sizePosition rounds down and rejects instead of clamping up to the minimum lot", () => {
  // EURUSD, 20 pip stop, $10 budget: 0.002 * 100000 = $200 per lot -> 0.05 lots, $10 risk
  const ok = sizePosition({ riskBudgetUsd: 10, pointsAtRisk: 0.002, pointValueUsd: 100000, volumeStep: 0.01, lotCeiling: 0.1 });
  assert.deepEqual(ok.ok && [ok.volume, Number(ok.riskUsd.toFixed(2))], [0.05, 10]);
  // ceiling applies
  const capped = sizePosition({ riskBudgetUsd: 100, pointsAtRisk: 0.002, pointValueUsd: 100000, volumeStep: 0.01, lotCeiling: 0.1 });
  assert.equal(capped.ok && capped.volume, 0.1);
  // gold, $20 stop, $6.13 budget: 0.01 lot loses $20 -> reject, not clamp to 0.01
  const gold = sizePosition({ riskBudgetUsd: 6.13, pointsAtRisk: 20, pointValueUsd: 100, volumeStep: 0.01, lotCeiling: 0.01 });
  assert.equal(gold.ok, false);
  assert.equal((gold as any).minLotRiskUsd, 20);
  // exact multiples do not lose a step to float error
  const exact = sizePosition({ riskBudgetUsd: 3, pointsAtRisk: 1, pointValueUsd: 100, volumeStep: 0.01, lotCeiling: 1 });
  assert.equal(exact.ok && exact.volume, 0.03);
  assert.equal(sizePosition({ riskBudgetUsd: 10, pointsAtRisk: 0, pointValueUsd: 100, volumeStep: 0.01, lotCeiling: 1 }).ok, false);
  assert.equal(sizePosition({ riskBudgetUsd: NaN, pointsAtRisk: 1, pointValueUsd: 100, volumeStep: 0.01, lotCeiling: 1 }).ok, false);
});

test("executionRewardRisk re-checks net R:R to TP2 with the widened stop", () => {
  // EURUSD long 1.1000, stop 1.0980 (20 pips), TP2 1.1040 (40 pips): ~2R gross
  assert.equal(executionRewardRisk("EURUSD", "LONG", 1.1, 1.098, 1.104).ok, true);
  // Same plan after the stop is widened to 1.0970 (30 pips): ~1.3R -> reject
  const widened = executionRewardRisk("EURUSD", "BUY", 1.1, 1.097, 1.104);
  assert.equal(widened.ok, false);
  assert.match((widened as any).reason, /target 2/);
  assert.equal(executionRewardRisk("EURUSD", "SHORT", 1.1, 1.102, 1.096).ok, true);
  assert.equal(executionRewardRisk("EURUSD", "SHORT", 1.1, 1.102, 0).ok, false);
  assert.equal(executionRewardRisk("EURUSD", "FLAT", 1.1, 1.102, 1.096).ok, false);
});

test("riskBasisStop prefers the executed stop over the agent's original stop", () => {
  assert.equal(riskBasisStop({ executed_stop: 1.097, initial: 1.098, stop: 1.1 }), 1.097);
  assert.equal(riskBasisStop({ initial: 1.098, stop: 1.1 }), 1.098);
  assert.equal(riskBasisStop({ stop: 1.1 }), 1.1);
  assert.equal(riskBasisStop(null), null);
});

test("manualClaimDecision: one execution per signal", () => {
  assert.deepEqual(manualClaimDecision({ status: "PENDING_APPROVAL", execution_claimed_at: null }, 0), { claim: true });
  assert.equal(manualClaimDecision({ status: "APPROVED", execution_claimed_at: "2026-12-20T10:00:00Z" }, 0).claim, false);
  assert.equal(manualClaimDecision({ status: "ACTIVE", execution_claimed_at: "2026-12-20T10:00:00Z" }, 0).claim, false);
  assert.equal(manualClaimDecision({ status: "REJECTED", execution_claimed_at: null }, 2).claim, false);
  assert.equal(manualClaimDecision({ status: "REJECTED", execution_claimed_at: null }, null).claim, false);
  // The desk rejected it before any trade was created: the operator may execute it.
  assert.deepEqual(manualClaimDecision({ status: "REJECTED", execution_claimed_at: "2026-12-20T10:00:00Z" }, 0), { claim: true });
});
