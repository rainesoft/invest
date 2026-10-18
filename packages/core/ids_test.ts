import assert from "node:assert/strict";
import { deterministicUuid } from "./ids.ts";

Deno.test("deterministicUuid is stable, UUID-shaped and input-sensitive", async () => {
  const a = await deterministicUuid("opp-1", "user-1", 0, "A");
  const b = await deterministicUuid("opp-1", "user-1", 0, "A");
  const c = await deterministicUuid("opp-1", "user-1", 0, "B");
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});
