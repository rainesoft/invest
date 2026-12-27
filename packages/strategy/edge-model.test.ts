import { test } from "node:test";
import assert from "node:assert/strict";
import { candidateFeatures } from "./candidate-features.ts";
import { buildEdgeModelReport, edgeModelMarkdown, MIN_EDGE_MODEL_N, tierFromModel, type ScoredCandidate } from "./edge-model.ts";

const snap = (o: Record<string, any> = {}) => ({
  current_price: 100, atr_14: 1, rsi_14: 60, adx_14: 25, volume_ratio: 1.2,
  recent_swing_high: 104, recent_swing_low: 96, trend_alignment: "BULLISH_TREND", htf_trend: "BULLISH",
  asian_sweep: "SWEPT_LOW", candlestick_pattern: "NONE", volume_regime: "NORMAL",
  sr_flip: { type: "BULLISH_SR_FLIP" }, ...o,
});

test("candidate features are side-relative", () => {
  const at = new Date("2026-12-24T11:36:00Z");
  const long = candidateFeatures(snap(), { side: "LONG", entry: 100, stop: 98.5, target: 103, at });
  assert.equal(long.ltf_with_trend, true);
  assert.equal(long.htf_with_trend, true);
  assert.equal(long.rsi_side, 60);
  assert.equal(long.range_pos_side, 0.5);
  assert.equal(long.stop_atr, 1.5);
  assert.equal(long.rr, 2);
  assert.equal(long.asian_sweep_with, true);
  assert.equal(long.sr_flip_with, true);
  assert.equal(long.hour_utc, 11);
  const short = candidateFeatures(snap({ current_price: 103 }), { side: "SHORT", stop: 104, target: 100, at });
  assert.equal(short.ltf_with_trend, false);
  assert.equal(short.rsi_side, 40);
  assert.equal(short.range_pos_side, 0.125);
  assert.equal(short.asian_sweep_with, false);
  assert.equal(short.sr_flip_with, false);
});

test("missing inputs are null, not zero", () => {
  const f = candidateFeatures({}, { side: "LONG" });
  assert.equal(f.adx, null);
  assert.equal(f.atr_pct, null);
  assert.equal(f.ltf_with_trend, null);
  assert.equal(f.rr, null);
});

function synthetic(n: number, informative: boolean): ScoredCandidate[] {
  // Deterministic pseudo-random sequence.
  let s = 7;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  return Array.from({ length: n }, (_, i) => {
    const withTrend = rnd() < 0.5;
    const p = informative ? (withTrend ? 0.65 : 0.2) : 0.4;
    const won = rnd() < p;
    const f = candidateFeatures(snap({ trend_alignment: withTrend ? "BULLISH_TREND" : "CHOP", adx_14: 10 + rnd() * 30 }),
      { side: "LONG", entry: 100, stop: 99, target: 102 });
    return { features: f, won, r: won ? 2 : -1, at: new Date(Date.UTC(2026, 0, 1) + i * 3600_000).toISOString() };
  });
}

test("edge model is inactive below the minimum", () => {
  const r = buildEdgeModelReport(synthetic(50, true));
  assert.equal(r.active, false);
  assert.equal(tierFromModel(r, synthetic(1, true)[0].features), null);
  assert.match(edgeModelMarkdown(r), /inactive, 50\/200/);
});

test("edge model finds a real feature and tiers it, out of sample", () => {
  const r = buildEdgeModelReport(synthetic(MIN_EDGE_MODEL_N * 2, true));
  assert.equal(r.active, true);
  assert.equal(r.useful, true);
  assert.ok((r.holdoutSkill ?? 0) > 0.05);
  assert.ok((r.holdoutSA.meanR ?? -1) > 0.3, `S/A picks should be profitable, got ${r.holdoutSA.meanR}`);
  const good = candidateFeatures(snap(), { side: "LONG", entry: 100, stop: 99, target: 102 });
  const bad = candidateFeatures(snap({ trend_alignment: "CHOP" }), { side: "LONG", entry: 100, stop: 99, target: 102 });
  assert.ok(tierFromModel(r, good) !== null);
  assert.equal(tierFromModel(r, bad), null);
});

test("edge model reports no skill on noise", () => {
  const r = buildEdgeModelReport(synthetic(MIN_EDGE_MODEL_N * 2, false));
  assert.equal(r.active, true);
  assert.ok((r.holdoutSkill ?? 0) < 0.05);
});
