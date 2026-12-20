import { test } from "node:test";
import assert from "node:assert/strict";
import { computeHash, hashBar } from "./hash.ts";

test("computeHash is lowercase hex SHA-256", async () => {
  assert.equal(
    await computeHash("abc"),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
  assert.equal(
    await computeHash(""),
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  );
});

// market_data_pti.hash values in the database were written with this exact
// format. If this test fails, stored bars would all look changed.
test("hashBar output is pinned for a fixed bar", async () => {
  const bar = { t: "2026-01-02T03:30:00.000Z", o: 2650.5, h: 2655.25, l: 2648, c: 2652.75, v: 1234 };
  assert.equal(
    await hashBar(bar),
    "a458b3e52687182603be1d31f25d7ba021b05ed31e4fd6e4ef9a58be6645868c",
  );
  assert.equal(await hashBar(bar), await computeHash("2026-01-02T03:30:00.000Z|2650.5|2655.25|2648|2652.75|1234"));
});

test("hashBar ignores extra fields and stringifies values as template literals do", async () => {
  const base = { t: "2026-01-02T03:30:00.000Z", o: 1, h: 2, l: 0.5, c: 1.5, v: 0 };
  assert.equal(await hashBar({ ...base, isoTime: "x", hash: "y" } as any), await hashBar(base));
  assert.equal(await hashBar({ ...base, v: undefined }), await computeHash("2026-01-02T03:30:00.000Z|1|2|0.5|1.5|undefined"));
});
