import { test } from "node:test";
import assert from "node:assert/strict";
import { marketClock, nextMarketOpen } from "./market.ts";

const sunday1820 = new Date("2026-12-20T18:20:00Z");
const fridayClose = "2026-12-18T21:30:00Z";

test("gold on Sunday afternoon is closed and reopens at Sunday 23:00 UTC", () => {
  const c = marketClock("XAUUSD", fridayClose, sunday1820);
  assert.equal(c.market_open, false);
  assert.equal(c.weekday_utc, "Sunday");
  assert.equal(c.last_bar_weekday_utc, "Friday");
  assert.equal(c.next_open_utc, "2026-12-20T23:00:00.000Z");
  assert.equal(c.last_bar_age_hours, 44.8);
  assert.match(c.note, /Market closed\. It is Sunday 18:20 UTC; the last bar is from Friday 21:30 UTC/);
});

test("crypto is always open and has no next open", () => {
  const c = marketClock("BTCUSD", "2026-12-20T18:00:00Z", sunday1820);
  assert.equal(c.market_open, true);
  assert.equal(c.next_open_utc, null);
  assert.equal(c.last_bar_age_hours, 0.3);
});

test("nextMarketOpen returns now when the market is open", () => {
  const monday = new Date("2026-12-21T10:00:00Z");
  assert.equal(nextMarketOpen("XAUUSD", monday)?.toISOString(), monday.toISOString());
});

test("a missing or invalid last bar is reported as null, not a crash", () => {
  const c = marketClock("UKOIL", "not-a-date", sunday1820);
  assert.equal(c.last_bar_utc, null);
  assert.equal(c.last_bar_age_hours, null);
});
