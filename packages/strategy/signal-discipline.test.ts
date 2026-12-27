// Runs under Node >= 22.18 (`node --test packages/strategy/*.test.ts`) and Deno (`deno test`).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  blocksCandidate, closedBars, concentrationBlock, concentrationSymbols, correlationGroupOf, isLiveSignal, netRewardRisk, orderTypeFor,
  repeatBlock, structuralLimitEntry, trendDisagreement,
} from "./signal-discipline.ts";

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

test("repeatBlock ignores expired signals the scorer has not reached yet", () => {
  const expired = { created_at: "2026-12-18T17:31:00Z", status: "EXPIRED", scored_at: null, r_multiple: null, closed_at: null };
  assert.equal(repeatBlock([expired], new Date("2026-12-21T08:00:00Z")), null);
  const approved = { ...expired, status: "APPROVED" };
  assert.match(String(repeatBlock([approved], new Date("2026-12-18T18:00:00Z"))), /still live/);
});

test("isLiveSignal: only unscored APPROVED, PENDING_APPROVAL and ACTIVE rows are live", () => {
  assert.equal(isLiveSignal({ status: "ACTIVE", scored_at: null }), true);
  assert.equal(isLiveSignal({ status: "PENDING_APPROVAL", scored_at: null }), true);
  assert.equal(isLiveSignal({ status: "ACTIVE", scored_at: "2026-12-18T20:00:00Z" }), false);
  for (const status of ["EXPIRED", "LOST", "WON", "REJECTED", null]) {
    assert.equal(isLiveSignal({ status, scored_at: null }), false);
  }
});

test("structuralLimitEntry keeps the model's level only on the passive side, inside the stop and reach", () => {
  // Short: price 3645, stop 3670, ATR 9. The FVG at 3652 is above the price and below the stop.
  assert.equal(structuralLimitEntry("SHORT", 3645, 3670, 3652, 9), 3652);
  assert.equal(structuralLimitEntry("SHORT", 3645, 3670, 3640, 9), null); // below the price: not a sell limit
  assert.equal(structuralLimitEntry("SHORT", 3645, 3670, 3656, 9), null); // 11 away: beyond one ATR
  assert.equal(structuralLimitEntry("SHORT", 3645, 3650, 3652, 9), null); // beyond the stop
  // Long mirrors it.
  assert.equal(structuralLimitEntry("LONG", 87.5, 87.0, 87.3, 0.3), 87.3);
  assert.equal(structuralLimitEntry("LONG", 87.5, 87.0, 87.6, 0.3), null);
  assert.equal(structuralLimitEntry("LONG", 87.5, 87.0, undefined, 0.3), null);
  assert.equal(structuralLimitEntry("LONG", 87.5, 87.0, Number.NaN, 0.3), null);
});

test("correlation groups: metals, oil, indices and crypto; BTC is not a USD asset", () => {
  assert.equal(correlationGroupOf("XAGUSD"), "PRECIOUS_METALS");
  assert.equal(correlationGroupOf("USOIL"), "CRUDE_OIL");
  assert.equal(correlationGroupOf("BTCUSD"), "CRYPTO");
  assert.equal(correlationGroupOf("EURUSD"), null);
  assert.deepEqual(concentrationSymbols("XAUUSD"), ["XAUUSD", "XAGUSD"]);
  assert.deepEqual(concentrationSymbols("EURUSD"), ["EURUSD"]);
});

test("concentrationBlock: one live idea per symbol and per correlated group and side", () => {
  const live = (symbol: string, side: string, status = "ACTIVE") =>
    ({ symbol, side, source: "agent-day", status, scored_at: null, created_at: "2026-12-18T09:31:00Z" });
  // The 18 Dec pattern: a gold short is live, then a silver short is proposed.
  assert.match(String(concentrationBlock({ symbol: "XAGUSD", side: "SHORT" }, [live("XAUUSD", "SHORT")])), /correlated XAUUSD/);
  // The opposite side on a correlated symbol is a different bet.
  assert.equal(concentrationBlock({ symbol: "XAGUSD", side: "LONG" }, [live("XAUUSD", "SHORT")]), null);
  // Same symbol, either side, any agent.
  assert.match(String(concentrationBlock({ symbol: "XAUUSD", side: "LONG" }, [live("XAUUSD", "SHORT")])), /still live/);
  // Over signals do not count, and unrelated symbols never block.
  assert.equal(concentrationBlock({ symbol: "XAGUSD", side: "SHORT" }, [live("XAUUSD", "SHORT", "EXPIRED")]), null);
  assert.equal(concentrationBlock({ symbol: "EURUSD", side: "SHORT" }, [live("XAUUSD", "SHORT")]), null);
});

test("blocksCandidate: a shadow row blocks only its own source", () => {
  assert.equal(blocksCandidate({ edge_shadow: false, source: "agent-day" }, "agent-swing"), true);
  assert.equal(blocksCandidate({ edge_shadow: null, source: "agent-day" }), true);
  assert.equal(blocksCandidate({ edge_shadow: true, source: "rule-donchian" }, "agent-day"), false);
  assert.equal(blocksCandidate({ edge_shadow: true, source: "rule-donchian" }), false);
  assert.equal(blocksCandidate({ edge_shadow: true, source: "agent-day" }, "agent-day"), true);
});

test("concentrationBlock: another source's shadow row never blocks a live candidate", () => {
  const shadow = { symbol: "XAUUSD", side: "LONG", source: "rule-donchian", status: "PENDING_APPROVAL", scored_at: null,
    created_at: "2026-12-23T00:20:00Z", edge_shadow: true };
  assert.equal(concentrationBlock({ symbol: "XAUUSD", side: "SHORT", source: "agent-day" }, [shadow]), null);
  assert.equal(concentrationBlock({ symbol: "XAGUSD", side: "LONG", source: "agent-swing" }, [shadow]), null);
  // The same source is still held to one open signal per symbol.
  assert.match(String(concentrationBlock({ symbol: "XAUUSD", side: "LONG", source: "rule-donchian" }, [shadow])), /still live/);
  // A published row blocks every source.
  assert.match(String(concentrationBlock({ symbol: "XAUUSD", side: "SHORT", source: "agent-day" }, [{ ...shadow, edge_shadow: false }])), /still live/);
});

import { citedLevel, swingStructuralEntry } from "./signal-discipline.ts";

test("swing entry keeps the cited level (the 24 Dec GBPJPY, EURUSD and USDCAD cases)", () => {
  // GBPJPY short: price 206.80, cited 208.1-208.6 zone, stop 209.80, daily ATR 1.02 (1.6 ATR away).
  const gj = swingStructuralEntry({ side: "SHORT", price: 206.8, stop: 209.8, dailyAtr: 1.02, modelEntry: 208.45 });
  assert.equal(gj.kind, "LIMIT");
  assert.equal((gj as any).entry, 208.45);
  // EURUSD short at the 1.0717 channel line, price 1.06933.
  const eu = swingStructuralEntry({ side: "SHORT", price: 1.06933, stop: 1.0755, dailyAtr: 0.0052, modelEntry: 1.0717 });
  assert.deepEqual([eu.kind, (eu as any).entry], ["LIMIT", 1.0717]);
  // USDCAD long at the 38.2% zone 1.428, price 1.43532.
  const uc = swingStructuralEntry({ side: "LONG", price: 1.43532, stop: 1.419, dailyAtr: 0.0098, modelEntry: 1.428 });
  assert.deepEqual([uc.kind, (uc as any).entry], ["LIMIT", 1.428]);
});

test("swing entry rejects a cited level it cannot honour, instead of going to market", () => {
  // Wrong side: a "sell limit" below the price.
  assert.equal(swingStructuralEntry({ side: "SHORT", price: 206.8, stop: 209.8, dailyAtr: 1, modelEntry: 205.9 }).kind, "REJECT");
  // Beyond the stop.
  assert.equal(swingStructuralEntry({ side: "SHORT", price: 206.8, stop: 209.8, dailyAtr: 2, modelEntry: 210.2 }).kind, "REJECT");
  // Out of reach: 3 daily ATRs away.
  const far = swingStructuralEntry({ side: "LONG", price: 100, stop: 90, dailyAtr: 1, modelEntry: 97 });
  assert.equal(far.kind, "REJECT");
  assert.match((far as any).reason, /3\.00 daily ATRs/);
});

test("swing entry: market when the model enters at the price, unless its Fibonacci level is a usable limit", () => {
  assert.equal(swingStructuralEntry({ side: "LONG", price: 100, stop: 97, dailyAtr: 1, modelEntry: 100.05 }).kind, "MARKET");
  const fib = swingStructuralEntry({ side: "LONG", price: 100, stop: 97, dailyAtr: 1, modelEntry: 100, fibEntryText: "61.8% retracement at $98.60" });
  assert.deepEqual([fib.kind, (fib as any).entry], ["LIMIT", 98.6]);
  // A Fibonacci level on the wrong side is ignored: market.
  assert.equal(swingStructuralEntry({ side: "LONG", price: 100, stop: 97, dailyAtr: 1, modelEntry: null, fibEntryText: "38.2% at 101.2" }).kind, "MARKET");
});

test("swing entry: an LTF level refines the cited limit only when close to it", () => {
  const near = swingStructuralEntry({ side: "SHORT", price: 206.8, stop: 209.8, dailyAtr: 1, modelEntry: 208.4, ltfLevels: [208.2, 207.0] });
  assert.equal((near as any).entry, 208.2);
  // 207.0 is 1.4 ATR from the cited level: it never replaces it.
  const far = swingStructuralEntry({ side: "SHORT", price: 206.8, stop: 209.8, dailyAtr: 1, modelEntry: 208.4, ltfLevels: [207.0, null] });
  assert.equal((far as any).entry, 208.4);
});

test("citedLevel reads the first price near the market, skipping percentages", () => {
  assert.equal(citedLevel("61.8% retracement at $1,950.50", 2000), 1950.5);
  assert.equal(citedLevel("38.2% zone at 1.428", 1.435), 1.428);
  assert.equal(citedLevel("no level here", 100), null);
  assert.equal(citedLevel("weekly 61.8%", 100), null);
});
