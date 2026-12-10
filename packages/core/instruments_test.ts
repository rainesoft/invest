import assert from "node:assert/strict";
import { CONSERVATIVE_FALLBACK_RATES, getContractSize, getQuoteCurrency, pointValueUsdPerLot } from "./instruments.ts";

const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

Deno.test("contract sizes: unknown symbols are null (never guessed)", () => {
  assert.equal(getContractSize("XAUUSD"), 100);
  assert.equal(getContractSize("EURUSD"), 100000);
  assert.equal(getContractSize("US500"), null);
  assert.equal(getContractSize("FOO"), null);
  assert.equal(pointValueUsdPerLot("FOO", 1), null);
  assert.equal(pointValueUsdPerLot("EURAUD", 1.6), null);
});

Deno.test("quote currencies", () => {
  assert.equal(getQuoteCurrency("EURUSD"), "USD");
  assert.equal(getQuoteCurrency("USDJPY"), "JPY");
  assert.equal(getQuoteCurrency("EURGBP"), "GBP");
  assert.equal(getQuoteCurrency("GER30"), "EUR");
  assert.equal(getQuoteCurrency("JP225"), "JPY");
  assert.equal(getQuoteCurrency("XAUUSD"), "USD");
});

Deno.test("USD-quoted instruments: point value = contract size", () => {
  assert.deepEqual(pointValueUsdPerLot("EURUSD", 1.1), { pointValueUsd: 100000, usedFallbackRate: false });
  assert.deepEqual(pointValueUsdPerLot("XAUUSD", 2400), { pointValueUsd: 100, usedFallbackRate: false });
  assert.deepEqual(pointValueUsdPerLot("US30", 40000), { pointValueUsd: 1, usedFallbackRate: false });
});

Deno.test("USD-base pairs convert at the pair's own price", () => {
  // 1 lot USDCAD, 1.0 CAD move = 100,000 CAD = 100,000 / 1.35 USD
  close(pointValueUsdPerLot("USDCAD", 1.35)!.pointValueUsd, 100000 / 1.35);
  close(pointValueUsdPerLot("USDCHF", 0.9)!.pointValueUsd, 100000 / 0.9);
  close(pointValueUsdPerLot("USDJPY", 150)!.pointValueUsd, 100000 / 150);
  assert.equal(pointValueUsdPerLot("USDCAD", 0), null);
  assert.equal(pointValueUsdPerLot("USDCAD", NaN), null);
});

Deno.test("JPY crosses convert via USDJPY, not the cross rate", () => {
  const live = pointValueUsdPerLot("EURJPY", 165, { USDJPY: 150 })!;
  close(live.pointValueUsd, 100000 / 150);
  assert.equal(live.usedFallbackRate, false);
  // Old (buggy) formula used 100000 / 165.
  assert.ok(Math.abs(live.pointValueUsd - 100000 / 165) > 1);

  const fallback = pointValueUsdPerLot("GBPJPY", 190)!;
  close(fallback.pointValueUsd, 100000 / CONSERVATIVE_FALLBACK_RATES.USDJPY);
  assert.equal(fallback.usedFallbackRate, true);

  close(pointValueUsdPerLot("JP225", 38000, { USDJPY: 150 })!.pointValueUsd, 100 / 150);
});

Deno.test("EUR/GBP quoted instruments convert via EURUSD/GBPUSD", () => {
  close(pointValueUsdPerLot("GER30", 18000, { EURUSD: 1.08 })!.pointValueUsd, 1.08);
  close(pointValueUsdPerLot("EURGBP", 0.85, { GBPUSD: 1.27 })!.pointValueUsd, 127000);
  const fb = pointValueUsdPerLot("EURGBP", 0.85)!;
  assert.equal(fb.usedFallbackRate, true);
  // Conservative fallback over-estimates point value (=> smaller size) vs realistic rates.
  assert.ok(fb.pointValueUsd > 100000 * 1.35);
});
