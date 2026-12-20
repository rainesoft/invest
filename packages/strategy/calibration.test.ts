// Runs under Node >= 22.18 (`node --test packages/strategy/*.test.ts`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCalibrationTable, calibratedConfidence, calibrationMarkdown, MIN_CALIBRATION_N, type CalibrationRow } from "./calibration.ts";

const rows = (n: number, confidence: number, winShare: number, winR = 1.5, lossR = -1): CalibrationRow[] =>
  Array.from({ length: n }, (_, i) => {
    const won = i < Math.round(n * winShare);
    return { confidence, won, r_multiple: won ? winR : lossR };
  });

test("buckets, win rates, mean R and Brier score", () => {
  const data = [...rows(10, 40, 0.3), ...rows(20, 60, 0.4), ...rows(20, 75, 0.5), ...rows(10, 90, 0.6)];
  const t = buildCalibrationTable(data);
  assert.equal(t.n, 60);
  assert.deepEqual(t.buckets.map((b) => b.n), [10, 20, 20, 10]);
  assert.deepEqual(t.buckets.map((b) => b.winRate), [0.3, 0.4, 0.5, 0.6]);
  assert.ok(Math.abs(t.buckets[2].meanR! - 0.25) < 1e-9); // 50% * 1.5 - 50% * 1
  // Bucket 85-100 at 90 stated: 6 wins (0.1^2) and 4 losses (0.9^2).
  assert.ok(Math.abs(t.buckets[3].brier! - (6 * 0.01 + 4 * 0.81) / 10) < 1e-9);
  assert.ok(t.brier! > 0 && t.brier! < 1);
  assert.ok(t.brierSkill! < 0, "overconfident forecasts score worse than the base rate");
  assert.equal(t.active, false);
});

test("bucket edges: 50 and 70 start a bucket, 100 is in the top bucket, out-of-range values clamp", () => {
  const t = buildCalibrationTable([
    { confidence: 49.9, won: false, r_multiple: -1 }, { confidence: 50, won: true, r_multiple: 1 },
    { confidence: 70, won: true, r_multiple: 1 }, { confidence: 100, won: false, r_multiple: -1 },
    { confidence: 120, won: true, r_multiple: 1 }, { confidence: NaN, won: true, r_multiple: 1 },
  ]);
  assert.deepEqual(t.buckets.map((b) => b.n), [1, 1, 1, 2]);
  assert.equal(t.n, 5, "non-finite confidence is ignored");
});

test("calibratedConfidence returns the raw value below the 100-signal threshold", () => {
  const t = buildCalibrationTable(rows(MIN_CALIBRATION_N - 1, 80, 0.3));
  assert.equal(t.active, false);
  assert.equal(calibratedConfidence(80, t), 80);
  assert.equal(calibratedConfidence(55, t), 55);
});

test("calibratedConfidence maps to the shrunk empirical win rate once there is enough data", () => {
  // 120 signals: 80s win 40% of the time; 60s win 45% (overall 42.5%).
  const data = [...rows(60, 80, 0.4), ...rows(60, 60, 0.45)];
  const t = buildCalibrationTable(data);
  assert.equal(t.active, true);
  const p = t.winRate!;
  const expected80 = Math.round(((24 + 20 * p) / (60 + 20)) * 100);
  assert.equal(calibratedConfidence(80, t), expected80);
  assert.ok(calibratedConfidence(80, t) < 50, "an overconfident 80 maps down");
  // An empty bucket falls back to the overall win rate (the prior alone).
  assert.equal(calibratedConfidence(30, t), Math.round(p * 100));
});

test("shrinkage keeps a tiny bucket near the overall mean", () => {
  const data = [...rows(115, 60, 0.4), { confidence: 92, won: true, r_multiple: 2 }, { confidence: 92, won: true, r_multiple: 2 }];
  const t = buildCalibrationTable(data);
  const top = t.buckets[3];
  assert.equal(top.winRate, 1);
  assert.ok(top.shrunkWinRate! < 0.5, `two wins should not read as 100%: ${top.shrunkWinRate}`);
});

test("markdown says when there is not enough data", () => {
  const md = calibrationMarkdown(buildCalibrationTable(rows(12, 75, 0.5)));
  assert.ok(md.includes("| 70-84 | 12 | 50% |"));
  assert.ok(md.includes("Not enough data"));
  assert.ok(calibrationMarkdown(buildCalibrationTable([])).includes("Scored signals: 0"));
});
