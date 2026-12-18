import { test } from "node:test";
import assert from "node:assert/strict";
import { detectVolumeSurge, newestBarIsForming } from "./volume.ts";

const start = Date.parse("2026-12-18T00:00:00Z");
const ts = (n: number) => Array.from({ length: n }, (_, i) => new Date(start + i * 30 * 60_000).toISOString());

test("forming 30m candle one minute in is ignored", () => {
  const times = ts(22);
  const vols = [...Array(21).fill(1000), 30]; // newest bar: 1 minute of volume
  const now = Date.parse(times[21]) + 60_000;
  assert.equal(newestBarIsForming(times, now), true);
  const r = detectVolumeSurge(vols, 20, times, now);
  assert.equal(r.volume_ratio, 1);
  assert.equal(r.volume_regime, "NORMAL");
});

test("without timestamps the newest bar is measured (old behaviour)", () => {
  const vols = [...Array(21).fill(1000), 30];
  assert.equal(detectVolumeSurge(vols).volume_regime, "ANEMIC");
});

test("historical bars (backtests) are treated as complete", () => {
  const times = ts(22);
  const vols = [...Array(21).fill(1000), 2000];
  const r = detectVolumeSurge(vols, 20, times, Date.parse("2027-06-01T00:00:00Z"));
  assert.equal(r.volume_ratio, 2);
  assert.equal(r.volume_surge, true);
});

test("weekend gap does not inflate the bar interval", () => {
  const times = [...ts(5), "2026-12-21T00:00:00.000Z"];
  assert.equal(newestBarIsForming(times, Date.parse("2026-12-21T00:10:00Z")), true);
  assert.equal(newestBarIsForming(times, Date.parse("2026-12-21T00:31:00Z")), false);
});

test("a genuinely quiet completed bar still reads anemic", () => {
  const times = ts(23);
  const vols = [...Array(21).fill(1000), 100, 5];
  const now = Date.parse(times[22]) + 60_000;
  assert.equal(detectVolumeSurge(vols, 20, times, now).volume_regime, "ANEMIC");
});
