import assert from "node:assert/strict";
import { atr, detectRegime, rsi, sma, smaCrossSignal } from "./index.ts";

Deno.test("sma: NaN warm-up then simple averages", () => {
  const out = sma([1, 2, 3, 4, 5], 3);
  assert.equal(out.length, 5);
  assert.ok(Number.isNaN(out[0]) && Number.isNaN(out[1]));
  assert.deepEqual(out.slice(2), [2, 3, 4]);
});

Deno.test("rsi: monotonic series saturate, values bounded", () => {
  const up = Array.from({ length: 30 }, (_, i) => 100 + i);
  const down = Array.from({ length: 30 }, (_, i) => 100 - i);
  const rUp = rsi(up, 14);
  const rDown = rsi(down, 14);
  assert.ok(Number.isNaN(rUp[13]));
  assert.ok(rUp[29] > 99);
  assert.equal(rDown[29], 0);
  const zigzag = Array.from({ length: 40 }, (_, i) => 100 + (i % 2 === 0 ? 1 : -1));
  for (const v of rsi(zigzag, 14).filter((x) => !Number.isNaN(x))) {
    assert.ok(v >= 0 && v <= 100);
    assert.ok(Math.abs(v - 50) < 5);
  }
});

Deno.test("atr: constant-range bars give the range", () => {
  const n = 20;
  const high = Array.from({ length: n }, () => 11);
  const low = Array.from({ length: n }, () => 9);
  const close = Array.from({ length: n }, () => 10);
  const out = atr(high, low, close, 14);
  assert.ok(Number.isNaN(out[12]));
  assert.equal(out[13], 2);
  assert.equal(out[19], 2);
});

Deno.test("atr: gaps count via true range", () => {
  const high = [10, 21];
  const low = [9, 20];
  const close = [10, 20.5];
  const out = atr(high, low, close, 1);
  assert.equal(out[1], 11); // |21 - prevClose 10|
});

Deno.test("smaCrossSignal and detectRegime sanity", () => {
  const prices = [...Array(25).fill(10), ...Array.from({ length: 10 }, (_, i) => 11 + i)];
  const sig = smaCrossSignal(prices, 3, 5);
  assert.ok(sig.includes(1));
  assert.equal(detectRegime([1, 2, 3]), "RANGE");
  assert.equal(detectRegime(Array(30).fill(100)), "RANGE");
});
