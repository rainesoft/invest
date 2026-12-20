import { test } from "node:test";
import assert from "node:assert/strict";
import { truncateWords } from "./text.ts";

test("short and empty strings are returned unchanged", () => {
  assert.equal(truncateWords("Gold rallies", 20), "Gold rallies");
  assert.equal(truncateWords("", 5), "");
  assert.equal(truncateWords("exactly10!", 10), "exactly10!");
});

test("cuts at the last space past the 10th character", () => {
  assert.equal(truncateWords("Gold rallies as the dollar slides on Fed bets", 25), "Gold rallies as the…");
});

test("cuts mid-word when the last space is too early", () => {
  assert.equal(truncateWords("Supercalifragilistic expialidocious", 15), "Supercalifragil…");
  assert.equal(truncateWords("Gold supercalifragilistic", 12), "Gold superca…");
});
