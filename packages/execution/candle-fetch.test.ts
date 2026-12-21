import { test } from "node:test";
import assert from "node:assert/strict";
import { describeFailure, fetchFirstCandles, isTemporary } from "./candle-fetch.ts";

const noWait = { wait: async () => {} };
const http = (status: number, body: string) => new Error(`MetaAPI Market Data error ${status}: ${body}`);

test("returns the first broker name that has candles, keeping earlier failures", async () => {
  const r = await fetchFirstCandles(["NAS100", "USTEC"], async (s) => {
    if (s === "NAS100") throw http(404, "Symbol not found");
    return [{ time: "t", close: 1 }];
  }, noWait);
  assert.equal(r.brokerSymbol, "USTEC");
  assert.equal(r.candles.length, 1);
  assert.deepEqual(r.failures, ["NAS100: 404 Symbol not found"]);
});

test("retries a rate-limited name once and succeeds", async () => {
  let calls = 0;
  const r = await fetchFirstCandles(["XAGUSD"], async () => {
    calls++;
    if (calls === 1) throw http(429, "Too many requests");
    return [{ time: "t" }];
  }, noWait);
  assert.equal(calls, 2);
  assert.equal(r.brokerSymbol, "XAGUSD");
  assert.deepEqual(r.failures, ["XAGUSD: 429 Too many requests"]);
});

test("does not retry names that answered 404", async () => {
  let calls = 0;
  const r = await fetchFirstCandles(["A", "B"], async () => {
    calls++;
    throw http(404, "nope");
  }, noWait);
  assert.equal(calls, 2);
  assert.equal(r.brokerSymbol, null);
  assert.equal(r.failures.length, 2);
});

test("reports timeouts and empty answers, retrying only the empty one", async () => {
  const timeout = Object.assign(new Error("The signal has been aborted"), { name: "TimeoutError" });
  const r = await fetchFirstCandles(["X", "Y"], async (s) => {
    if (s === "X") throw timeout;
    return [];
  }, noWait);
  assert.deepEqual(r.failures, ["X: timeout", "Y: empty", "Y (retry): empty"]);
});

test("failure reasons are one short line", () => {
  assert.equal(describeFailure(http(500, "line one\n  line two")), "500 line one line two");
  assert.ok(describeFailure(http(503, "x".repeat(300))).length <= 84);
  assert.equal(isTemporary("503 unavailable"), true);
  assert.equal(isTemporary("404 not found"), false);
  assert.equal(isTemporary("timeout"), false);
});
