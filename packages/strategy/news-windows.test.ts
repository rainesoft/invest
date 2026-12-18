import { test } from "node:test";
import assert from "node:assert/strict";
import { activeNewsWindow, orderDeadline, usCashOpen } from "./news-windows.ts";

test("US cash open is 14:30 UTC in winter and 13:30 UTC in summer, none at weekends", () => {
  assert.equal(usCashOpen(new Date("2026-12-18T00:00:00Z"))?.toISOString(), "2026-12-18T14:30:00.000Z");
  assert.equal(usCashOpen(new Date("2026-07-15T00:00:00Z"))?.toISOString(), "2026-07-15T13:30:00.000Z");
  assert.equal(usCashOpen(new Date("2026-12-19T00:00:00Z")), null);
});

test("crypto pauses ±30 min around the US open; gold does not", () => {
  assert.equal(activeNewsWindow("BTCUSD", new Date("2026-12-18T14:05:00Z"), null)?.label, "US cash open");
  assert.equal(activeNewsWindow("BTCUSD", new Date("2026-12-18T15:05:00Z"), null), null);
  assert.equal(activeNewsWindow("XAUUSD", new Date("2026-12-18T14:30:00Z"), null), null);
});

test("high-impact USD events pause macro symbols, including indices", () => {
  const events = [{ impact: "High", country: "USD", date: "2026-12-18T15:00:00Z", title: "UoM Sentiment" }];
  assert.equal(activeNewsWindow("US30", new Date("2026-12-18T15:20:00Z"), events)?.label, "UoM Sentiment");
  assert.equal(activeNewsWindow("EURUSD", new Date("2026-12-18T15:20:00Z"), events), null);
});

test("an order is pulled when the next news window starts, if that is before its lifetime ends", () => {
  const d = orderDeadline("BTCUSD", new Date("2026-12-18T12:07:00Z"), 2 * 3_600_000, null);
  assert.equal(d.at.toISOString(), "2026-12-18T14:00:00.000Z");
  assert.match(d.reason, /US cash open/);
  const g = orderDeadline("XAUUSD", new Date("2026-12-18T12:07:00Z"), 2 * 3_600_000, null);
  assert.equal(g.at.toISOString(), "2026-12-18T14:07:00.000Z");
});
