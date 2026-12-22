import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkNewsAssessment, currenciesFor, filterHeadlines, headlineId, headlineQueriesFor, hourStart,
  httpHost, isFreshTimestamp, parseRssItems, publisherDomain, verifyHeadlineId,
  FORCED_NEUTRAL_MAX_CONFIDENCE, NARRATIVE_MAX, NEWS_FX_MAJORS, NEWS_SYMBOLS,
} from "./news-analyst.ts";

const NOW = new Date("2026-12-20T12:30:00Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();

const ev = (url: string, h = 2, claim = "Fed held rates and signalled two cuts in 2027") =>
  ({ url, published_at: hoursAgo(h), claim });

test("fresh timestamps: within the window, not far in the future, parseable", () => {
  assert.equal(isFreshTimestamp(hoursAgo(3), NOW), true);
  assert.equal(isFreshTimestamp(hoursAgo(25), NOW), false);
  assert.equal(isFreshTimestamp(hoursAgo(-2), NOW), false);
  assert.equal(isFreshTimestamp("yesterday", NOW), false);
  assert.equal(isFreshTimestamp(undefined, NOW), false);
  assert.equal(isFreshTimestamp(hoursAgo(60), NOW, 72), true);
});

test("hosts and publishers", () => {
  assert.equal(httpHost("https://www.reuters.com/a"), "reuters.com");
  assert.equal(httpHost("ftp://reuters.com/a"), null);
  assert.equal(httpHost("javascript:alert(1)"), null);
  assert.equal(httpHost("https://localhost/x"), null);
  assert.equal(publisherDomain("uk.reuters.com"), "reuters.com");
  assert.equal(publisherDomain("news.bbc.co.uk"), "bbc.co.uk");
  assert.equal(publisherDomain("ecb.europa.eu"), "ecb.europa.eu");
});

test("query plan follows the asset class", () => {
  assert.equal(headlineQueriesFor("XAUUSD").tavily.length, 2);
  assert.match(headlineQueriesFor("XAUUSD").tavily[1], /Gold/);
  assert.match(headlineQueriesFor("UKOIL").tavily[1], /Crude/);
  assert.match(headlineQueriesFor("BTCUSD").tavily[1], /Bitcoin/);
  assert.ok(headlineQueriesFor("BTCUSD").rss.some((u) => u.includes("cointelegraph")));
  assert.ok(!headlineQueriesFor("US30").rss.some((u) => u.includes("cointelegraph")));
  assert.deepEqual(currenciesFor("EURJPY").sort(), ["EUR", "JPY", "USD"]);
  assert.deepEqual(currenciesFor("XAUUSD"), ["USD"]);
});

test("RSS items need a title, an http link and a date", () => {
  const xml = `<rss><channel>
    <item><title><![CDATA[Gold slips as yields rise]]></title><link>https://www.forexlive.com/news/gold-1</link><pubDate>Sun, 20 Dec 2026 11:00:00 GMT</pubDate></item>
    <item><title>No date</title><link>https://www.forexlive.com/news/x</link></item>
    <item><title>Bad link</title><link>javascript:void(0)</link><pubDate>Sun, 20 Dec 2026 11:00:00 GMT</pubDate></item>
  </channel></rss>`;
  const items = parseRssItems(xml);
  assert.equal(items.length, 1);
  assert.equal(items[0].title, "Gold slips as yields rise");
  assert.equal(items[0].published_at, "2026-12-20T11:00:00.000Z");
});

test("headline filter drops stale, social and duplicate items, newest first", () => {
  const { kept, stale, social } = filterHeadlines([
    { title: "Old news", url: "https://www.reuters.com/old", published_at: hoursAgo(30) },
    { title: "Repost", url: "https://www.instagram.com/p/1", published_at: hoursAgo(1) },
    { title: "Fed holds", url: "https://www.reuters.com/fed", published_at: hoursAgo(3) },
    { title: "Fed holds", url: "https://www.cnbc.com/fed", published_at: hoursAgo(2) },
    { title: "Yields climb", url: "https://www.cnbc.com/yields", published_at: hoursAgo(1) },
  ], NOW);
  assert.equal(stale, 1);
  assert.equal(social, 1);
  assert.deepEqual(kept.map((h) => h.title), ["Yields climb", "Fed holds"]);
  assert.equal(kept[1].source, "reuters.com");
});

test("headline ids verify for the same URL within the TTL only", async () => {
  const id = await headlineId("k1", "https://www.reuters.com/fed", NOW);
  assert.equal(await verifyHeadlineId("k1", "https://www.reuters.com/fed", id, NOW), true);
  assert.equal(await verifyHeadlineId("k1", "https://www.reuters.com/other", id, NOW), false);
  assert.equal(await verifyHeadlineId("k2", "https://www.reuters.com/fed", id, NOW), false);
  assert.equal(await verifyHeadlineId("k1", "https://www.reuters.com/fed", id, new Date(NOW.getTime() + 4 * 3_600_000)), false);
  assert.equal(await verifyHeadlineId("k1", "https://www.reuters.com/fed", "garbage", NOW), false);
  assert.equal(await verifyHeadlineId("", "https://www.reuters.com/fed", id, NOW), false);
});

test("a directional bias with two independent recent sources is kept", () => {
  const c = checkNewsAssessment({
    symbol: "XAUUSD", macro_bias: "BULLISH", confidence: 70, narrative: "Dovish Fed and softer yields.", horizon_hours: 6,
    evidence: [ev("https://www.reuters.com/fed"), ev("https://www.cnbc.com/gold")],
  }, { now: NOW, verifiedIds: new Set([0]) });
  assert.equal(c.ok, true);
  assert.equal(c.macro_bias, "BULLISH");
  assert.equal(c.confidence, 70);
  assert.equal(c.forced_neutral_reason, null);
  assert.deepEqual(c.independent_sources.sort(), ["cnbc.com", "reuters.com"]);
  assert.equal(c.evidence[0].provenance, "headlines");
  assert.equal(c.evidence[1].provenance, "web");
});

test("one outlet twice, social, or stale sources force NEUTRAL", () => {
  const sameOutlet = checkNewsAssessment({
    symbol: "XAUUSD", macro_bias: "BEARISH", confidence: 80, narrative: "Hawkish Fed.",
    evidence: [ev("https://www.reuters.com/a"), ev("https://uk.reuters.com/b")],
  }, { now: NOW });
  assert.equal(sameOutlet.macro_bias, "NEUTRAL");
  assert.equal(sameOutlet.requested_bias, "BEARISH");
  assert.equal(sameOutlet.confidence, FORCED_NEUTRAL_MAX_CONFIDENCE);
  assert.match(sameOutlet.forced_neutral_reason ?? "", /got 1/);

  const social = checkNewsAssessment({
    symbol: "BTCUSD", macro_bias: "BULLISH", confidence: 60, narrative: "ETF inflows.",
    evidence: [ev("https://www.coindesk.com/a"), ev("https://x.com/someone/status/1")],
  }, { now: NOW });
  assert.equal(social.macro_bias, "NEUTRAL");
  assert.equal(social.rejected_evidence[0].reason, "social media is not a source");

  const stale = checkNewsAssessment({
    symbol: "UKOIL", macro_bias: "BULLISH", confidence: 60, narrative: "Supply cut.",
    evidence: [ev("https://www.reuters.com/a", 100), ev("https://www.cnbc.com/b", 2)],
  }, { now: NOW });
  assert.equal(stale.macro_bias, "NEUTRAL");
  assert.equal(stale.evidence.length, 2);
  assert.equal(stale.evidence[0].recent, false);
});

test("bad evidence items are rejected with a reason", () => {
  const c = checkNewsAssessment({
    symbol: "US30", macro_bias: "NEUTRAL", confidence: 30, narrative: "Mixed.",
    evidence: [
      { url: "not a url", published_at: hoursAgo(1), claim: "x" },
      { url: "https://www.cnbc.com/a", published_at: "soon", claim: "x" },
      { url: "https://www.cnbc.com/b", published_at: hoursAgo(-5), claim: "x" },
      { url: "https://www.cnbc.com/c", published_at: hoursAgo(1), claim: "  " },
      ev("https://www.cnbc.com/d"), ev("https://www.cnbc.com/d"),
    ],
  }, { now: NOW });
  assert.equal(c.ok, true);
  assert.deepEqual(c.rejected_evidence.map((r) => r.reason), [
    "not an http(s) URL", "published_at missing or not a date", "published_at is in the future", "claim is empty", "duplicate URL",
  ]);
  assert.equal(c.evidence.length, 1);
});

test("symbol, bias and narrative are validated; horizon, confidence and narrative are clamped", () => {
  assert.equal(checkNewsAssessment({ symbol: "DOGEUSD", macro_bias: "NEUTRAL", confidence: 10, narrative: "x" }, { now: NOW }).ok, false);
  assert.equal(checkNewsAssessment({ symbol: "XAUUSD", macro_bias: "VOLATILITY_LOCKOUT", confidence: 10, narrative: "x" }, { now: NOW }).ok, false);
  assert.equal(checkNewsAssessment({ symbol: "XAUUSD", macro_bias: "NEUTRAL", confidence: 10, narrative: "  " }, { now: NOW }).ok, false);
  const c = checkNewsAssessment({
    symbol: "xauusd", macro_bias: "NEUTRAL", confidence: 140, narrative: "a".repeat(5000), horizon_hours: 72,
  }, { now: NOW });
  assert.equal(c.ok, true);
  assert.equal(c.horizon_hours, 24);
  assert.equal(c.confidence, 100);
  assert.equal(c.narrative.length, NARRATIVE_MAX);
  assert.equal(c.narrative_truncated, true);
  assert.equal(checkNewsAssessment({ symbol: "XAUUSD", macro_bias: "NEUTRAL", confidence: 10, narrative: "x", horizon_hours: 0 }, { now: NOW }).horizon_hours, 1);
  assert.equal(checkNewsAssessment({ symbol: "XAUUSD", macro_bias: "NEUTRAL", confidence: 10, narrative: "x" }, { now: NOW }).horizon_hours, 4);
});

test("hourStart truncates to the UTC hour", () => {
  assert.equal(hourStart(NOW).toISOString(), "2026-12-20T12:00:00.000Z");
});

test("forex majors are all assessable, with both currencies' events", () => {
  for (const s of NEWS_FX_MAJORS) assert.ok(NEWS_SYMBOLS.includes(s), `${s} missing from NEWS_SYMBOLS`);
  assert.deepEqual(currenciesFor("USDCAD").sort(), ["CAD", "USD"]);
  assert.deepEqual(currenciesFor("USDCHF").sort(), ["CHF", "USD"]);
  assert.match(headlineQueriesFor("USDCAD").tavily[1], /USD CAD USDCAD central bank/);
});

test("the forex deployment names exactly the forex majors", async () => {
  const { readFile } = await import("node:fs/promises");
  const yaml = await readFile(new URL("../../managed-agents/deployments/news-fx-hourly.yaml", import.meta.url), "utf8");
  const listed = [...(yaml.match(/symbols \[([^\]]*)\]/)?.[1] ?? "").matchAll(/[A-Z]{6}/g)].map((m) => m[0]);
  assert.deepEqual(listed, NEWS_FX_MAJORS);
});
