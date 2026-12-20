import { test } from "node:test";
import assert from "node:assert/strict";
import { insertAuditLog, insertAuditLogSafe, insertSystemAuditLog } from "./audit.ts";
import { computeHash } from "./hash.ts";

const UUID = "11111111-2222-4333-8444-555555555555";

/** Minimal stand-in for the supabase-js query builder used by audit.ts. */
function fakeSupabase(opts: { lastHash?: string; insertError?: { message: string }; selectThrows?: Error } = {}) {
  const inserted: any[] = [];
  const client = {
    from(table: string) {
      assert.equal(table, "audit_log");
      return {
        select() { return this; },
        order() { return this; },
        limit() { return this; },
        async maybeSingle() {
          if (opts.selectThrows) throw opts.selectThrows;
          return { data: opts.lastHash === undefined ? null : { hash: opts.lastHash } };
        },
        async insert(row: any) {
          inserted.push(row);
          return { error: opts.insertError ?? null };
        },
      };
    },
  };
  return { client, inserted };
}

async function captureErrors(fn: () => Promise<unknown>) {
  const logged: unknown[][] = [];
  const orig = console.error;
  console.error = (...args: unknown[]) => { logged.push(args); };
  try { await fn(); } finally { console.error = orig; }
  return logged;
}

test("insertAuditLog chains the hash, drops non-UUID ids and returns the hash", async () => {
  const { client, inserted } = fakeSupabase({ lastHash: "prev" });
  const entry = { actor_type: "SYSTEM", action: "X", entity_type: "trade", entity_id: "global", actor_id: UUID, payload_json: { a: 1 } };
  const hash = await insertAuditLog(client, entry);
  assert.equal(hash, await computeHash("prev" + JSON.stringify(entry)));
  assert.deepEqual(inserted, [{ actor_type: "SYSTEM", action: "X", entity_type: "trade", actor_id: UUID, payload_json: { a: 1 }, hash }]);
});

test("insertAuditLog throws on an insert error", async () => {
  const { client } = fakeSupabase({ insertError: { message: "boom" } });
  await assert.rejects(insertAuditLog(client, { actor_type: "SYSTEM", action: "X" }), /boom/);
});

test("insertAuditLogSafe writes the same row, ignores insert errors and logs exceptions", async () => {
  const entry = { actor_type: "SYSTEM", action: "X", entity_id: UUID };
  const a = fakeSupabase({ lastHash: "p" });
  const b = fakeSupabase({ lastHash: "p", insertError: { message: "ignored" } });
  await insertAuditLog(a.client, entry);
  const quiet = await captureErrors(() => insertAuditLogSafe(b.client, entry, "[Audit Log]"));
  assert.deepEqual(b.inserted, a.inserted);
  assert.equal(quiet.length, 0);

  const c = fakeSupabase({ selectThrows: new Error("down") });
  const logged = await captureErrors(() => insertAuditLogSafe(c.client, entry, "[Audit Log]"));
  assert.equal(logged.length, 1);
  assert.equal(logged[0][0], "[Audit Log] Failed to insert audit log:");
});

test("insertSystemAuditLog builds the SYSTEM row from the entry", async () => {
  const { client, inserted } = fakeSupabase({ lastHash: "prev" });
  const entry = { action: "SYNC", entity_id: "not-a-uuid", actor_id: UUID };
  await insertSystemAuditLog(client, entry, { logLabel: "[VPS Poll]" });
  assert.deepEqual(inserted, [{
    actor_type: "SYSTEM",
    action: "SYNC",
    entity_type: "system",
    payload_json: {},
    hash: await computeHash("prev" + JSON.stringify(entry)),
    actor_id: UUID,
  }]);
});

test("insertSystemAuditLog logs insert errors only when asked", async () => {
  const entry = { action: "SYNC" };
  const silent = await captureErrors(() =>
    insertSystemAuditLog(fakeSupabase({ insertError: { message: "x" } }).client, entry, { logLabel: "[VPS Poll]" }));
  assert.equal(silent.length, 0);

  const err = { message: "x" };
  const loud = await captureErrors(() =>
    insertSystemAuditLog(fakeSupabase({ insertError: err }).client, entry, { logLabel: "[Agent SRE]", logInsertError: true }));
  assert.deepEqual(loud, [["[Agent SRE] Failed to insert audit log:", err]]);

  const thrown = new Error("down");
  const caught = await captureErrors(() =>
    insertSystemAuditLog(fakeSupabase({ selectThrows: thrown }).client, entry, { logLabel: "[History Sync]" }));
  assert.deepEqual(caught, [["[History Sync] Failed to insert audit log:", thrown]]);
});
