// Runs under Node >= 22.18 (`node --test packages/strategy/*.test.ts`) and Deno (`deno test`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { interventionRegime, quoteHeadline } from "./intervention-regime.ts";

test("words from different headlines no longer combine into an intervention", () => {
  // 23-24 Dec 2026: a Japan headline plus unrelated currency and warning headlines vetoed USDJPY longs.
  const items = [
    "[sentiment] Japan services PPI misses at 3.7%",
    "Asian currency markets steady on US-China truce",
    "Analysts warn of thin holiday liquidity",
    "[sentiment] BoJ tightens policy as expected, rounding out historic year",
  ];
  assert.deepEqual(interventionRegime(items), { jpy: null, chf: null, hawkishFed: null });
});

test("a single intervention or official-warning headline still counts", () => {
  assert.ok(interventionRegime(["Japan intervenes? Bank of Japan intervention suspected as yen jumps"]).jpy);
  assert.ok(interventionRegime(["Kanda says ready for intervention if yen moves are excessive"]).jpy);
  assert.ok(interventionRegime(["Japan's top currency diplomat warns on rapid yen moves"]).jpy);
  assert.ok(interventionRegime(["SNB stands ready to intervene; Swiss National Bank intervention in FX"]).chf);
});

test("a BoJ rate hike is policy, not intervention", () => {
  assert.equal(interventionRegime(["BoJ rate hike expected in January, sources say"]).jpy, null);
});

test("hawkish Fed needs a hawkish headline and no dovish one", () => {
  assert.ok(interventionRegime(["Hawkish Fed minutes lift Treasury yields"]).hawkishFed);
  assert.equal(interventionRegime(["Hawkish Fed minutes lift yields", "Traders still price a rate cut in June"]).hawkishFed, null);
  // Words split across headlines don't match.
  assert.equal(interventionRegime(["Fed speakers today", "Hawkish tone at the ECB"]).hawkishFed, null);
});

test("quoteHeadline trims long headlines", () => {
  assert.equal(quoteHeadline("a  b\nc"), "a b c");
  assert.equal(quoteHeadline("x".repeat(200)).length, 140);
});
