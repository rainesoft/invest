import { test } from "node:test";
import assert from "node:assert/strict";
import { closedBarsFromCache, type CachedBarRow } from "./bar-cache.ts";

const H4 = 4 * 3_600_000;
const now = new Date("2026-12-22T14:30:00Z");

/** `count` 4H rows, newest first, the newest opening at `newestOpen`. */
function rows(count: number, newestOpen: string): CachedBarRow[] {
  const start = Date.parse(newestOpen);
  return Array.from({ length: count }, (_, i) => {
    const t = new Date(start - i * H4).toISOString();
    return { ts: t, o: "1", h: "2", l: "0.5", c: String(1 + i / 100), v: "10" };
  });
}

test("serves the closed bars when the newest cached row is the forming bar", () => {
  const cached = rows(300, "2026-12-22T12:00:00Z");
  const bars = closedBarsFromCache(cached, H4, 300, now);
  assert.ok(bars);
  assert.equal(bars.length, 299);
  assert.equal(bars[bars.length - 1].t, "2026-12-22T08:00:00.000Z", "the forming 12:00 bar is left out");
  assert.ok(Date.parse(bars[0].t) < Date.parse(bars[1].t), "oldest first");
  assert.equal(typeof bars[0].c, "number");
});

test("fetches live when the forming bar is not cached yet", () => {
  // Newest cached row is the 08:00 bar: it may have been written before it closed.
  assert.equal(closedBarsFromCache(rows(300, "2026-12-22T08:00:00Z"), H4, 300, now), null);
});

test("fetches live when the cache is short of history or empty", () => {
  assert.equal(closedBarsFromCache(rows(120, "2026-12-22T12:00:00Z"), H4, 300, now), null);
  assert.equal(closedBarsFromCache([], H4, 300, now), null);
  assert.equal(closedBarsFromCache(null, H4, 300, now), null);
});

test("fetches live for a newest row dated in the future or unreadable", () => {
  assert.equal(closedBarsFromCache(rows(300, "2026-12-22T16:00:00Z"), H4, 300, now), null);
  assert.equal(closedBarsFromCache([{ ts: "not a date", o: 1, h: 1, l: 1, c: 1, v: 1 }], H4, 1, now), null);
});
