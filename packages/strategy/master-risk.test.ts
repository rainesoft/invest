import { test } from "node:test";
import assert from "node:assert/strict";
import { parseMasterRiskSettings } from "./master-risk.ts";

test("a valid master row is used as it is", () => {
  assert.deepEqual(
    parseMasterRiskSettings({ portfolio_capital: "583.08", risk_per_trade_pct: "0.01", high_water_mark_equity: "583.08" }),
    { ok: true, portfolioCapital: 583.08, riskPerTradePct: 0.01, highWaterMark: 583.08 },
  );
});

test("a missing high-water mark falls back to capital, never to a default account", () => {
  const r = parseMasterRiskSettings({ portfolio_capital: 583.08, risk_per_trade_pct: 0.01, high_water_mark_equity: null });
  assert.equal(r.ok && r.highWaterMark, 583.08);
});

test("read errors, a missing row and bad values stop the run", () => {
  const bad = [
    parseMasterRiskSettings(null, { message: "timeout" }),
    parseMasterRiskSettings(null),
    parseMasterRiskSettings({ portfolio_capital: 0, risk_per_trade_pct: 0.01 }),
    parseMasterRiskSettings({ portfolio_capital: null, risk_per_trade_pct: 0.01 }),
    parseMasterRiskSettings({ portfolio_capital: 583, risk_per_trade_pct: 0 }),
    parseMasterRiskSettings({ portfolio_capital: 583, risk_per_trade_pct: 1 }),
  ];
  for (const r of bad) assert.equal(r.ok, false);
  const e = parseMasterRiskSettings(null, { message: "timeout" });
  assert.match(!e.ok ? e.reason : "", /timeout/);
});

test("heat budget: from live capital, stored % can only lower the cap", async () => {
  const { heatBudget } = await import("./master-risk.ts");
  const a = heatBudget({ portfolio_capital: 583.08, max_portfolio_heat_pct: 0.05 }, 0.08);
  assert.ok(a.ok && Math.abs(a.maxAllowedHeatUsd - 29.154) < 1e-9 && a.heatPct === 0.05);
  const b = heatBudget({ portfolio_capital: 583.08, max_portfolio_heat_pct: 0.2 }, 0.08);
  assert.ok(b.ok && b.heatPct === 0.08);
  const c = heatBudget({ portfolio_capital: 583.08, max_portfolio_heat_pct: null }, 0.08);
  assert.ok(c.ok && c.heatPct === 0.08);
  for (const row of [null, undefined, { portfolio_capital: 0 }, { portfolio_capital: null }, { portfolio_capital: "abc" }]) {
    assert.equal(heatBudget(row, 0.08).ok, false);
  }
});
