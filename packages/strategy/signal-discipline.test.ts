// Runs under Node >= 22.18 (`node --test packages/strategy/*.test.ts`) and Deno (`deno test`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { closedBars, netRewardRisk, orderTypeFor, repeatBlock, trendDisagreement } from "./signal-discipline.ts";

test("closedBars drops only the bar still forming", () => {
  const bars = [{ t: "2026-12-18T14:00:00Z" }, { t: "2026-12-18T14:30:00Z" }];
  assert.equal(closedBars(bars, 1_800_000, new Date("2026-12-18T14:31:00Z")).length, 1);
  assert.equal(closedBars(bars, 1_800_000, new Date("2026-12-18T15:00:00Z")).length, 2);
});

test("trends must agree: daily and an active intraday trend in the trade direction", () => {
  assert.equal(trendDisagreement("SHORT", "BEARISH", "BEARISH_TREND"), null);
  assert.match(trendDisagreement("SHORT", "BEARISH", "BEARISH_PULLBACK")!, /intraday/); // selling a rally
  assert.match(trendDisagreement("LONG", "BEARISH", "BULLISH_TREND")!, /daily/);
  assert.match(trendDisagreement("LONG", "CHOP", "BULLISH_TREND")!, /daily/);
  assert.match(trendDisagreement("SHORT", "BEARISH", "CHOP")!, /intraday/);
});

test("order type follows the side of the market, never the strategy label", () => {
  assert.equal(orderTypeFor("SHORT", 48953, 48968), "SELL STOP"); // the 18 Dec US30 'SELL LIMIT'
  assert.equal(orderTypeFor("SHORT", 48990, 48968), "SELL LIMIT");
  assert.equal(orderTypeFor("LONG", 87.1, 87.4), "BUY LIMIT");
  assert.equal(orderTypeFor("LONG", 87.6, 87.4), "BUY STOP");
  assert.equal(orderTypeFor("LONG", 3650.2, 3650.0), "BUY MARKET");
});

test("net R:R charges costs on both legs", () => {
  // UKOIL: 0.06 spread + 1.5bps x2 slippage on ~87.5 = 0.086; risk 0.5, reward 0.8.
  const r = netRewardRisk("UKOIL", "LONG", 87.5, 87.0, 88.3);
  assert.equal(r.gross, 1.6);
  assert.ok(r.net < 1.5 && r.net > 1.2, `net ${r.net}`);
  assert.ok(r.costR > 0.15);
  assert.equal(netRewardRisk("UKOIL", "LONG", 87.5, 88.0, 88.3).net, 0); // stop on the wrong side
});

test("one live idea per symbol and side, and a cooldown after a loss", () => {
  const now = new Date("2026-12-19T12:00:00Z");
  const live = { created_at: "2026-12-19T10:00:00Z", status: "APPROVED", scored_at: null, r_multiple: null, closed_at: null };
  const lost = { created_at: "2026-12-18T20:00:00Z", status: "LOST", scored_at: "2026-12-19T01:00:00Z", r_multiple: -1.2, closed_at: "2026-12-19T00:30:00Z" };
  const oldLoss = { ...lost, closed_at: "2026-12-17T00:30:00Z", scored_at: "2026-12-17T01:00:00Z" };
  const won = { ...lost, r_multiple: 1.4, status: "WON" };
  assert.match(repeatBlock([live], now)!, /still live/);
  assert.match(repeatBlock([lost], now)!, /lost -1.20R/);
  assert.equal(repeatBlock([oldLoss], now), null);
  assert.equal(repeatBlock([won], now), null);
  assert.equal(repeatBlock([{ ...live, status: "REJECTED" }], now), null);
});
