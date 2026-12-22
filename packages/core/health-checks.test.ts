import { test } from "node:test";
import assert from "node:assert/strict";
import {
  analystGapIssue, isDailyDigestRun, isDeliberateSkip, isStandAsideCategory, newsShadowGapIssue, pipelineStarvation, reasonCategory, telegramWebhookIssue,
  undeliveredSignals, unconfirmedSignupsIssue,
} from "./health-checks.ts";

test("reason categories group the same filter despite different numbers", () => {
  const a = reasonCategory("Zero-Token Pre-Filter: Anemic relative volume (RVOL 3% < 65% 20-SMA). LLM skipped.");
  const b = reasonCategory("Zero-Token Pre-Filter: Anemic relative volume (RVOL 7% < 65% 20-SMA). LLM skipped.");
  assert.equal(a, "Anemic relative volume");
  assert.equal(a, b);
  assert.equal(reasonCategory("REJECTED: Account-Aware Stop Bound exceeded on XAUUSD. Stop distance"), "Account-Aware Stop Bound exceeded on XAUUSD");
});

test("pipeline starvation: the 18 Dec RVOL bug is caught, a normal day is not", () => {
  const rvol = Array.from({ length: 20 }, (_, i) => `Zero-Token Pre-Filter: Anemic relative volume (RVOL ${i % 8}% < 65%)`);
  const issue = pipelineStarvation({ runs: 12, aiReached: 0, preAiReasons: rvol, windowHours: 6 });
  assert.equal(issue!.severity, "issue");
  assert.match(issue!.message, /100% of 20 rejections were "Anemic relative volume"/);
  assert.equal(pipelineStarvation({ runs: 12, aiReached: 2, preAiReasons: rvol, windowHours: 6 }), null);
  assert.equal(pipelineStarvation({ runs: 2, aiReached: 0, preAiReasons: rvol, windowHours: 6 }), null);
});

test("pipeline starvation: a discipline stand-aside is a notice, not an alert (21 Dec false alarm)", () => {
  const reasons = [
    ...Array(37).fill("Trend agreement: intraday trend is CHOP, not BEARISH_TREND. Stand aside."),
    ...Array(9).fill("Zero-Token Pre-Filter: Structural R:R hurdle insufficient (1:0.61 < 1:1.50 institutional floor). LLM skipped."),
  ];
  const finding = pipelineStarvation({ runs: 38, aiReached: 0, preAiReasons: reasons, windowHours: 6 });
  assert.equal(finding!.severity, "notice");
  assert.match(finding!.message, /80% of 46 rejections were the "Trend agreement" rule/);
  assert.ok(isStandAsideCategory("Concentration limit"));
  assert.ok(isStandAsideCategory("One idea per symbol and side"));
  assert.ok(!isStandAsideCategory("Structural R"));
});

test("news shadow gap: alerts on weekdays 09-21 UTC after 3h of silence", () => {
  const mon10 = new Date("2026-12-21T10:30:00Z");
  assert.equal(newsShadowGapIssue(mon10, new Date("2026-12-21T09:16:00Z")), null);
  assert.match(newsShadowGapIssue(mon10, new Date("2026-12-21T06:16:00Z"))!, /4\.2h/);
  assert.match(newsShadowGapIssue(mon10, null)!, /ever/);
  assert.equal(newsShadowGapIssue(new Date("2026-12-21T07:30:00Z"), null), null);
  assert.equal(newsShadowGapIssue(new Date("2026-12-26T12:00:00Z"), null), null);
});

test("undelivered signals only when there were signals and no chats", () => {
  assert.match(undeliveredSignals(3, 0)!, /3 A\/S-Tier/);
  assert.equal(undeliveredSignals(3, 1), null);
  assert.equal(undeliveredSignals(0, 0), null);
});

test("telegram webhook: wrong URL, recent errors and backlog are flagged", () => {
  const now = new Date("2026-12-18T12:00:00Z");
  const ok = { url: "https://x.supabase.co/functions/v1/telegram-webhook", pending_update_count: 0 };
  assert.equal(telegramWebhookIssue(ok, now), null);
  assert.match(telegramWebhookIssue({ url: "" }, now)!, /Not Set/);
  assert.match(telegramWebhookIssue({ ...ok, last_error_date: now.getTime() / 1000 - 600, last_error_message: "401" }, now)!, /Errors/);
  assert.equal(telegramWebhookIssue({ ...ok, last_error_date: now.getTime() / 1000 - 86_400 }, now), null);
  assert.match(telegramWebhookIssue({ ...ok, pending_update_count: 80 }, now)!, /Backlog/);
  assert.match(telegramWebhookIssue(null, now)!, /Unreachable/);
});

test("unconfirmed signups alert from three", () => {
  assert.equal(unconfirmedSignupsIssue(2), null);
  assert.match(unconfirmedSignupsIssue(3)!, /3 RaineInvest signups/);
});

test("analyst gap: weekday hours for intraday, Tue-Fri for swing", () => {
  const fri15 = new Date("2026-12-18T15:00:00Z");
  assert.equal(analystGapIssue(fri15, new Date("2026-12-18T14:05:00Z"), new Date("2026-12-17T22:41:00Z")), null);
  assert.match(analystGapIssue(fri15, new Date("2026-12-18T10:00:00Z"), new Date("2026-12-17T22:41:00Z"))!, /intraday/);
  assert.match(analystGapIssue(fri15, new Date("2026-12-18T14:05:00Z"), new Date("2026-12-15T10:00:00Z"))!, /swing/);
  assert.equal(analystGapIssue(new Date("2026-12-19T15:00:00Z"), null, null), null);
});

test("daily digest runs at 07 UTC", () => {
  assert.equal(isDailyDigestRun(new Date("2026-12-18T07:15:00Z")), true);
  assert.equal(isDailyDigestRun(new Date("2026-12-18T08:15:00Z")), false);
});

test("agent-trade's deliberate 503 on a failed broker read is not an HTTP fault", () => {
  const skip = '{"ok":false,"skipped":"broker read failed","reason":"positions read failed (HTTP 429)"}';
  assert.equal(isDeliberateSkip({ status_code: 503, content: skip, error_msg: null }), true);
  assert.equal(isDeliberateSkip({ status_code: 503, content: "Service Unavailable" }), false);
  assert.equal(isDeliberateSkip({ status_code: 500, content: skip }), false);
  assert.equal(isDeliberateSkip({ status_code: 503, content: skip, error_msg: "Timeout" }), false);
  assert.equal(isDeliberateSkip({ status_code: 503, content: '{"ok":false,"skipped":""}' }), false);
});
