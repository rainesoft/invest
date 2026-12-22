import { test } from "node:test";
import assert from "node:assert/strict";
import { cachedMacroEvents } from "./news.ts";

function fakeSupabase(value: unknown, fail = false) {
  return {
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => {
            if (fail) throw new Error("db down");
            return { data: value === undefined ? null : { value } };
          },
        }),
      }),
    }),
  };
}

test("cachedMacroEvents reads agent-news's calendar cache without a live fetch", async () => {
  const cached = [{ title: "CPI", country: "USD", impact: "High", date: "2026-12-23T08:30:00-05:00" }];
  const realFetch = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = (async () => { fetched++; return new Response("[]"); }) as typeof fetch;
  try {
    assert.deepEqual(await cachedMacroEvents(fakeSupabase(cached)), cached);
    assert.equal(fetched, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("cachedMacroEvents falls back to ForexFactory when the cache is empty or unreadable", async () => {
  const live = [{ title: "ECB", country: "EUR", impact: "High", date: "2026-12-23T07:45:00-05:00" }];
  const realFetch = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = (async () => { fetched++; return new Response(JSON.stringify(live)); }) as typeof fetch;
  try {
    assert.deepEqual(await cachedMacroEvents(fakeSupabase([])), live);
    assert.deepEqual(await cachedMacroEvents(fakeSupabase(undefined)), live);
    assert.deepEqual(await cachedMacroEvents(fakeSupabase(null, true)), live);
    assert.equal(fetched, 3);
  } finally {
    globalThis.fetch = realFetch;
  }
});
