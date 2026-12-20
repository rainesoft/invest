import { test } from "node:test";
import assert from "node:assert/strict";
import { contextTtlHours, isSocialSource } from "./news-quality.ts";

test("social posts are rejected by host", () => {
  assert.equal(isSocialSource({ url: "https://www.instagram.com/p/abc/", title: "Oil set for weekly gain" }), true);
  assert.equal(isSocialSource({ url: "https://m.facebook.com/reuters/posts/1", title: "Oil heads for 5% gain" }), true);
  assert.equal(isSocialSource({ url: "https://x.com/someone/status/1", title: "BTC" }), true);
});

test("social posts are rejected by title when the URL is a wrapper", () => {
  assert.equal(isSocialSource({ url: "https://news.example.com/a", title: 'Reuters on Facebook: "Oil heads for 5% weekly gain"' }), true);
  assert.equal(isSocialSource({ url: null, title: 'Asia One News on Instagram: "Brent gains"' }), true);
});

test("news sites pass", () => {
  assert.equal(isSocialSource({ url: "https://www.reuters.com/markets/commodities/oil-1", title: "Oil rises on supply fears" }), false);
  assert.equal(isSocialSource({ url: "https://www.forexlive.com/news/x", title: "Gold slips as yields rise" }), false);
  assert.equal(isSocialSource({ url: "not a url", title: "Fed holds rates" }), false);
});

test("a running theme lives longer than a single headline", () => {
  assert.equal(contextTtlHours(0), 4);
  assert.equal(contextTtlHours(1), 4);
  assert.equal(contextTtlHours(2), 12);
  assert.equal(contextTtlHours(7), 12);
});
