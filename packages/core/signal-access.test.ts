import { test } from "node:test";
import assert from "node:assert/strict";
import { isPaidSubscription, splitSignalRecipients } from "./signal-access.ts";

test("only an active pro subscription is paid", () => {
  assert.equal(isPaidSubscription({ user_id: "a", plan_tier: "pro", status: "active" }), true);
  assert.equal(isPaidSubscription({ user_id: "a", plan_tier: "pro", status: "canceled" }), false);
  assert.equal(isPaidSubscription({ user_id: "a", plan_tier: "free", status: "active" }), false);
  assert.equal(isPaidSubscription(null), false);
});

test("paid users, admins and the master account get full signals; others get the teaser", () => {
  const r = splitSignalRecipients(
    [
      { user_id: "paid", telegram_chat_id: " 1 " },
      { user_id: "free", telegram_chat_id: "2" },
      { user_id: "lapsed", telegram_chat_id: "3" },
      { user_id: "admin", telegram_chat_id: "4" },
      { user_id: "master", telegram_chat_id: "5", is_master_account: true },
      { user_id: "nochat", telegram_chat_id: "  " },
    ],
    [
      { user_id: "paid", plan_tier: "pro", status: "active" },
      { user_id: "lapsed", plan_tier: "free", status: "canceled" },
    ],
    ["admin"],
  );
  assert.deepEqual(r.full.sort(), ["1", "4", "5"]);
  assert.deepEqual(r.teaser.sort(), ["2", "3"]);
});

test("a chat shared by a paid and a free account is sent the full signal once", () => {
  const r = splitSignalRecipients(
    [{ user_id: "free", telegram_chat_id: "9" }, { user_id: "paid", telegram_chat_id: "9" }],
    [{ user_id: "paid", plan_tier: "pro", status: "active" }],
  );
  assert.deepEqual(r, { full: ["9"], teaser: [] });
});
