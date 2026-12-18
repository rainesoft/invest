import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveProposal, type ResolvableProposal } from "./analyst-outcome.ts";

const bar = (ts: string, h: number, l: number, c: number) => ({ ts: `2026-12-18T${ts}:00Z`, h, l, c });
const short = (over: Partial<ResolvableProposal> = {}): ResolvableProposal => ({
  profile: "intraday", direction: "SHORT", entry_price: 45000, stop_loss: 45500,
  take_profit_1: 44000, take_profit_2: 43500, created_at: "2026-12-18T07:03:00Z", ...over,
});

test("18 Dec BTCUSD: an unfilled short is NOT_FILLED after 2 hours, not filled at 14:30", () => {
  const bars = [bar("07:30", 44880, 44690, 44770), bar("08:00", 44870, 44560, 44610), bar("08:30", 44760, 44530, 44650),
    bar("09:00", 44690, 44490, 44640), bar("09:30", 44710, 44320, 44360), bar("14:30", 45498, 44114, 44715)];
  const r = resolveProposal(short(), bars);
  assert.equal(r.outcome, "NOT_FILLED");
  assert.equal(r.outcome_at, "2026-12-18T09:03:00.000Z");
});

test("the fill bar counts the stop but not the target", () => {
  const r = resolveProposal(short({ created_at: "2026-12-18T14:20:00Z" }), [bar("14:30", 45600, 43900, 44700)]);
  assert.equal(r.outcome, "LOST");
  assert.equal(r.r_multiple, -1);
  const r2 = resolveProposal(short({ created_at: "2026-12-18T14:20:00Z" }), [bar("14:30", 45100, 43900, 44700)]);
  assert.equal(r2.outcome, null);
  assert.equal(r2.filled_at, "2026-12-18T14:30:00.000Z");
});

test("after the fill: target first wins at TP1's R, a bar touching both loses", () => {
  const fill = bar("10:00", 45050, 44900, 44950);
  assert.deepEqual(
    resolveProposal(short({ created_at: "2026-12-18T09:55:00Z" }), [fill, bar("10:30", 45100, 43990, 44100)]),
    { outcome: "WON", outcome_at: "2026-12-18T10:30:00Z", filled_at: "2026-12-18T10:00:00.000Z", r_multiple: 2 },
  );
  assert.equal(
    resolveProposal(short({ created_at: "2026-12-18T09:55:00Z" }), [fill, bar("10:30", 45600, 43990, 44100)]).outcome,
    "LOST",
  );
});

test("target reached before the order filled is CANCELLED", () => {
  const r = resolveProposal(short(), [bar("07:30", 44800, 43950, 44000)]);
  assert.equal(r.outcome, "CANCELLED");
});

test("the stored deadline (pulled before news) is used over the default lifetime", () => {
  const r = resolveProposal(short({ expires_at: "2026-12-18T08:00:00Z" }), [bar("07:30", 44900, 44700, 44800), bar("08:00", 45100, 44800, 45000)]);
  assert.equal(r.outcome, "NOT_FILLED");
  assert.equal(r.outcome_at, "2026-12-18T08:00:00.000Z");
});

test("a long held past 24 hours is EXPIRED at the last close", () => {
  const p: ResolvableProposal = { profile: "intraday", direction: "LONG", entry_price: 100, stop_loss: 98,
    take_profit_1: 106, take_profit_2: 110, created_at: "2026-12-18T07:00:00Z" };
  const bars = [{ ts: "2026-12-18T07:00:00Z", h: 101, l: 99.5, c: 100.5 }, { ts: "2026-12-19T07:00:00Z", h: 102, l: 100.5, c: 101 }];
  const r = resolveProposal(p, bars);
  assert.equal(r.outcome, "EXPIRED");
  assert.equal(r.r_multiple, 0.5);
});

test("no bars after the deadline (market closed) still resolves NOT_FILLED", () => {
  const r = resolveProposal(short(), [], new Date("2026-12-18T10:00:00Z"));
  assert.equal(r.outcome, "NOT_FILLED");
  assert.equal(resolveProposal(short(), [], new Date("2026-12-18T08:00:00Z")).outcome, null);
});
