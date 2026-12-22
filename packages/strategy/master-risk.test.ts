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
