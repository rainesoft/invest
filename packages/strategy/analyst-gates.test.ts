// Tests for the analyst pre-AI gates. Every case pins the clock, so results do not depend on when they run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { exposureGate, macroBlackoutGate, runPreAiGates, timeGate } from "./analyst-gates.ts";

// 2026-12-14 is a Monday.
const at = (iso: string) => new Date(iso);
const MON_10 = at("2026-12-14T10:00:00Z");

test("both profiles pass a liquid weekday slot", () => {
  for (const s of ["EURUSD", "XAUUSD", "US30", "BTCUSD", "USDJPY"]) {
    assert.equal(timeGate("intraday", s, false, MON_10), null, `intraday ${s}`);
    assert.equal(timeGate("swing", s, false, MON_10), null, `swing ${s}`);
  }
});

test("market hours: forex closed on Saturday unless manual", () => {
  const sat = at("2026-12-19T12:00:00Z");
  assert.equal(timeGate("swing", "EURUSD", false, sat)?.layer, "Market Hours");
  assert.equal(timeGate("intraday", "EURUSD", false, sat)?.layer, "Market Hours");
  assert.equal(timeGate("swing", "EURUSD", true, sat), null);
});

test("swing: late-week freeze from Thursday 16:00, crypto exempt", () => {
  assert.equal(timeGate("swing", "EURUSD", false, at("2026-12-17T15:59:00Z")), null);
  const thu = timeGate("swing", "EURUSD", false, at("2026-12-17T16:00:00Z"));
  assert.equal(thu?.layer, "Late-Week Swing Gate");
  assert.equal(thu?.auditAction, "REJECTED_BY_WEEKEND_PROXIMITY_GATE");
  assert.match(thu!.reason, /Late Thursday \(16:00 UTC\)/);
  assert.match(timeGate("swing", "XAUUSD", false, at("2026-12-18T09:05:00Z"))!.reason, /Friday \(09:05 UTC\)/);
  assert.equal(timeGate("swing", "BTCUSD", false, at("2026-12-18T09:05:00Z")), null);
});

test("swing: rollover window 21:00-22:15 for non-crypto", () => {
  assert.equal(timeGate("swing", "EURUSD", false, at("2026-12-15T21:30:00Z"))?.layer, "Spread Gate");
  assert.equal(timeGate("swing", "EURUSD", false, at("2026-12-15T22:16:00Z")), null);
  assert.equal(timeGate("swing", "BTCUSD", false, at("2026-12-15T21:30:00Z")), null);
});

test("intraday: index session gate 22:00-06:00", () => {
  const r = timeGate("intraday", "US30", false, at("2026-12-15T05:00:00Z"));
  assert.equal(r?.layer, "Session Gate");
  assert.match(r!.reason, /index liquidity/);
  assert.equal(timeGate("intraday", "US30", false, at("2026-12-15T06:00:00Z")), null);
});

test("intraday: weekend crypto gate Friday 21:00-24:00 and Sunday before 18:00, Saturday open", () => {
  assert.equal(timeGate("intraday", "BTCUSD", false, at("2026-12-18T20:59:00Z")), null);
  const fri = timeGate("intraday", "BTCUSD", false, at("2026-12-18T21:00:00Z"));
  assert.equal(fri?.layer, "Weekend Crypto Gate");
  assert.equal(fri?.auditAction, "REJECTED_BY_WEEKEND_CRYPTO_GATE");
  assert.equal(timeGate("intraday", "ETHUSD", false, at("2026-12-20T17:59:00Z"))?.layer, "Weekend Crypto Gate");
  assert.equal(timeGate("intraday", "ETHUSD", false, at("2026-12-20T18:01:00Z")), null);
  assert.equal(timeGate("intraday", "BTCUSD", true, at("2026-12-19T12:00:00Z")), null);
  assert.equal(timeGate("intraday", "BTCUSD", false, at("2026-12-19T00:01:00Z")), null);
  assert.equal(timeGate("intraday", "ETHUSD", false, at("2026-12-19T14:01:00Z")), null);
  assert.equal(timeGate("intraday", "BTCUSD", false, at("2026-12-20T00:01:00Z"))?.layer, "Weekend Crypto Gate");
});

test("intraday: late-session cutoff 18:30-22:00, crypto and US equities exempt", () => {
  const t = at("2026-12-15T19:00:00Z");
  assert.equal(timeGate("intraday", "EURUSD", false, t)?.layer, "Session Cutoff");
  assert.equal(timeGate("intraday", "BTCUSD", false, t), null);
  assert.equal(timeGate("intraday", "AAPL", false, t), null);
  assert.equal(timeGate("intraday", "EURUSD", false, at("2026-12-15T18:29:00Z")), null);
});

test("intraday: Asian kill zone blocks non-Asian assets only", () => {
  const t = at("2026-12-15T02:00:00Z");
  const r = timeGate("intraday", "EURUSD", false, t);
  assert.equal(r?.layer, "Session Gate");
  assert.equal(r?.auditAction, "REJECTED_BY_SESSION_GATE");
  assert.equal(timeGate("intraday", "USDJPY", false, t), null);
  assert.equal(timeGate("intraday", "BTCUSD", false, t), null);
});

test("intraday: oil rollover applies to manual runs too", () => {
  const t = at("2026-12-15T21:10:00Z");
  assert.equal(timeGate("intraday", "UKOIL", true, t)?.layer, "Session Filter");
  assert.equal(timeGate("intraday", "XAUUSD", true, t), null);
});

test("macro blackout: high-impact events within ±30 min halt listed symbols and forex pairs", () => {
  const now = MON_10;
  const events = [
    { impact: "High", country: "USD", date: "2026-12-14T10:25:00Z", title: "CPI" },
    { impact: "High", country: "EUR", date: "2026-12-14T10:00:00Z", title: "ECB" },
    { impact: "Medium", country: "USD", date: "2026-12-14T10:00:00Z", title: "Claims" },
  ];
  const r = macroBlackoutGate("UKOIL", events, now);
  assert.equal(r?.layer, "Layer 0");
  assert.match(r!.reason, /\(CPI\)$/);
  // Forex pairs pause for either currency: EURUSD for the ECB as well as US CPI.
  assert.match(macroBlackoutGate("EURUSD", events, now)!.reason, /High-Impact news event \((ECB|CPI)\)$/);
  assert.equal(macroBlackoutGate("GBPJPY", events, now), null);
  assert.equal(macroBlackoutGate("XAUUSD", events, at("2026-12-14T09:54:00Z")), null);
  assert.equal(macroBlackoutGate("XAUUSD", null, now), null);
});

function fakeSupabase(rows: { symbol: string; side: string; status: string }[]) {
  return {
    from: () => {
      let filtered = rows;
      const q: any = {
        select: () => q,
        eq: (col: string, v: string) => { filtered = filtered.filter((r: any) => r[col] === v); return q; },
        in: (col: string, vs: string[]) => { filtered = filtered.filter((r: any) => vs.includes(r[col])); return q; },
        then: (res: any) => res({ data: filtered, error: null }),
      };
      return q;
    },
  };
}

test("exposure: own symbol live, then correlated peer live", async () => {
  const sb = fakeSupabase([
    { symbol: "XAUUSD", side: "LONG", status: "PROCESSING" },
    { symbol: "EURUSD", side: "SHORT", status: "CLOSED" },
  ]);
  assert.equal((await exposureGate(sb, "XAUUSD", false))?.layer, "Exposure Guard");
  const peer = await exposureGate(sb, "XAGUSD", false);
  assert.equal(peer?.layer, "Correlation Shield");
  assert.match(peer!.reason, /XAUUSD \(LONG\)/);
  assert.equal(await exposureGate(sb, "GBPUSD", false), null);
  assert.equal(await exposureGate(sb, "XAUUSD", true), null);
});

test("runPreAiGates: time gate wins before any database call", async () => {
  const sb = { from: () => { throw new Error("database should not be queried"); } };
  const r = await runPreAiGates({ profile: "intraday", symbol: "EURUSD", isManual: false, supabase: sb, now: at("2026-12-15T02:00:00Z") });
  assert.equal(r?.layer, "Session Gate");
});
