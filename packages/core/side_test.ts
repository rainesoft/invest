import assert from "node:assert/strict";
import { isLongSide, normalizeSide, resolveAiDirection, tryNormalizeSide } from "./side.ts";

Deno.test("normalizeSide maps LONG/BUY and SHORT/SELL case-insensitively", () => {
  assert.equal(normalizeSide("LONG"), "LONG");
  assert.equal(normalizeSide("long"), "LONG");
  assert.equal(normalizeSide("Buy"), "LONG");
  assert.equal(normalizeSide(" BUY "), "LONG");
  assert.equal(normalizeSide("SHORT"), "SHORT");
  assert.equal(normalizeSide("short"), "SHORT");
  assert.equal(normalizeSide("SELL"), "SHORT");
  assert.equal(normalizeSide("sell"), "SHORT");
});

Deno.test("normalizeSide throws on anything else", () => {
  for (const bad of ["", "NONE", "REQUIRE_LTF_DRILLDOWN", "bullish", null, undefined, 1, {}]) {
    assert.throws(() => normalizeSide(bad as unknown), /Invalid trade side/);
    assert.equal(tryNormalizeSide(bad as unknown), null);
  }
});

Deno.test("isLongSide", () => {
  assert.equal(isLongSide("BUY"), true);
  assert.equal(isLongSide("SHORT"), false);
  assert.throws(() => isLongSide("NONE"));
});

Deno.test("resolveAiDirection", () => {
  assert.equal(resolveAiDirection(undefined, "LONG"), "LONG");
  assert.equal(resolveAiDirection("sell", "SHORT"), "SHORT");
  assert.equal(resolveAiDirection("", "short"), "SHORT");
  assert.equal(resolveAiDirection(null, "REQUIRE_LTF_DRILLDOWN"), "REQUIRE_LTF_DRILLDOWN");
  assert.equal(resolveAiDirection("LONG", "REQUIRE_LTF_DRILLDOWN"), "LONG");
  assert.equal(resolveAiDirection("LONG", "SHORT"), null); // contradiction
  assert.equal(resolveAiDirection("bullish", "LONG"), null); // garbage
  assert.equal(resolveAiDirection(undefined, undefined), null);
  assert.equal(resolveAiDirection(undefined, "NONE"), null);
  assert.equal(resolveAiDirection(undefined, 42), null);
});
