import { test } from "node:test";
import assert from "node:assert/strict";
import {
  brokerProfit, classifyAccountRead, classifyListRead, classifyPositionRead, readBrokerAccount, readBrokerList, readBrokerPosition, reconcileBroker, reverseSyncGate,
  weekendDefenseDecision,
} from "./broker-reads.ts";

/** Fake MetaApi GET: a route maps to { status, body }, an Error (dropped connection) or a hang (timeout). */
function broker(routes: Record<string, any>, timeoutMs = 50) {
  const calls: { path: string; method: string }[] = [];
  const fetchFn = (async (url: string, init: any) => {
    const path = url.split("/accounts/acc")[1];
    calls.push({ path, method: init.method });
    const r = routes[path];
    if (r instanceof Error) throw r;
    if (r === "hang") {
      // AbortSignal.timeout timers do not keep Node alive, so hold the loop open until the abort fires.
      const keepAlive = setTimeout(() => {}, 10_000);
      return await new Promise((_, reject) => init.signal.addEventListener("abort", () => {
        clearTimeout(keepAlive);
        reject(init.signal.reason);
      }));
    }
    if (r === undefined) return new Response("{}", { status: 404 });
    const body = typeof r.body === "string" ? r.body : JSON.stringify(r.body);
    return new Response(body, { status: r.status ?? 200 });
  }) as any;
  return { cfg: { token: "t", accountId: "acc", baseUrl: "https://x", fetchFn, timeoutMs }, calls };
}

const pos = (o: any = {}) => ({ id: "11", symbol: "XAUUSD", openPrice: 2400, currentPrice: 2390, profit: -12.5, takeProfit: 2450, ...o });

test("only a 404 means the position is gone; other failures are failed reads", () => {
  assert.deepEqual(classifyPositionRead(404, undefined), { kind: "not_found" });
  assert.equal(classifyPositionRead(500, undefined).kind, "failed");
  assert.equal(classifyPositionRead(429, undefined).kind, "failed");
  assert.equal(classifyPositionRead(200, null).kind, "failed");
  assert.equal(classifyPositionRead(200, []).kind, "failed");
  assert.equal(classifyPositionRead(200, { error: "NotSynchronized" }).kind, "failed");
  assert.equal(classifyPositionRead(200, pos()).kind, "open");
});

test("a list read counts only when it is a 2xx array", () => {
  assert.equal(classifyListRead(200, []).ok, true);
  assert.equal(classifyListRead(500, undefined).ok, false);
  assert.equal(classifyListRead(404, undefined).ok, false);
  assert.equal(classifyListRead(200, { error: "x" }).ok, false);
  assert.equal(classifyListRead(200, undefined).ok, false);
});

test("readBrokerPosition turns network errors, timeouts and bad bodies into failed reads, never throws", async () => {
  assert.equal((await readBrokerPosition(broker({ "/positions/11": new Error("ECONNRESET") }).cfg, "11")).kind, "failed");
  assert.equal((await readBrokerPosition(broker({ "/positions/11": "hang" }).cfg, "11")).kind, "failed");
  assert.equal((await readBrokerPosition(broker({ "/positions/11": { status: 503, body: {} } }).cfg, "11")).kind, "failed");
  assert.equal((await readBrokerPosition(broker({ "/positions/11": { body: "not json" } }).cfg, "11")).kind, "failed");
  assert.equal((await readBrokerPosition(broker({}).cfg, "11")).kind, "not_found");
  const ok = await readBrokerPosition(broker({ "/positions/11": { body: pos() } }).cfg, "11");
  assert.equal(ok.kind, "open");
});

test("reads only use GET", async () => {
  const { cfg, calls } = broker({ "/positions": { body: [] }, "/orders": { body: [] }, "/positions/11": { body: pos() } });
  await readBrokerList(cfg, "/positions");
  await readBrokerList(cfg, "/orders");
  await readBrokerPosition(cfg, "11");
  assert.deepEqual(calls.map((c) => c.method), ["GET", "GET", "GET"]);
});

test("weekend defense: a failed read never closes or moves the stop", () => {
  for (const read of [
    { kind: "failed" as const, reason: "HTTP 500" },
    { kind: "failed" as const, reason: "The operation was aborted due to timeout" },
  ]) {
    const d = weekendDefenseDecision(read);
    assert.equal(d.action, "skip");
    assert.match((d as any).reason, /broker read failed/);
  }
});

test("weekend defense: a missing profit or open price is unclear, not zero", () => {
  assert.equal(weekendDefenseDecision({ kind: "open", position: pos({ profit: undefined }) }).action, "skip");
  assert.equal(weekendDefenseDecision({ kind: "open", position: pos({ profit: null }) }).action, "skip");
  assert.equal(weekendDefenseDecision({ kind: "open", position: pos({ profit: "abc" }) }).action, "skip");
  assert.equal(weekendDefenseDecision({ kind: "open", position: pos({ profit: 5, openPrice: undefined }) }).action, "skip");
});

test("weekend defense: verified reads behave as before", () => {
  assert.deepEqual(weekendDefenseDecision({ kind: "not_found" }), { action: "mark_closed" });
  assert.deepEqual(weekendDefenseDecision({ kind: "open", position: pos({ profit: -12.5 }) }), { action: "close", profit: -12.5 });
  assert.deepEqual(weekendDefenseDecision({ kind: "open", position: pos({ profit: 0 }) }), { action: "close", profit: 0 });
  assert.deepEqual(
    weekendDefenseDecision({ kind: "open", position: pos({ profit: 30 }) }),
    { action: "breakeven", profit: 30, openPrice: 2400, takeProfit: 2450 },
  );
  // No broker TP: NaN is passed on so modifyPosition refuses rather than deleting the TP.
  const noTp = weekendDefenseDecision({ kind: "open", position: pos({ profit: 30, takeProfit: undefined }) });
  assert.equal(noTp.action, "breakeven");
  assert.ok(Number.isNaN((noTp as any).takeProfit));
});

test("reverse sync: either list failing aborts the pass", () => {
  const ok = { ok: true as const, items: [{ id: "1" }] };
  const bad = { ok: false as const, reason: "HTTP 500" };
  assert.equal(reverseSyncGate(ok, bad).proceed, false);
  assert.equal(reverseSyncGate(bad, ok).proceed, false);
  assert.equal(reverseSyncGate(bad, bad).proceed, false);
  assert.match((reverseSyncGate(ok, bad) as any).reason, /orders read failed/);
  const go = reverseSyncGate(ok, { ok: true, items: [] });
  assert.equal(go.proceed, true);
  assert.deepEqual((go as any).positions, [{ id: "1" }]);
});

test("reverse sync: a dropped orders read is not an empty order book", async () => {
  const { cfg } = broker({ "/positions": { body: [pos()] }, "/orders": new Error("socket hang up") });
  const gate = reverseSyncGate(await readBrokerList(cfg, "/positions"), await readBrokerList(cfg, "/orders"));
  assert.equal(gate.proceed, false);
  const timedOut = broker({ "/positions": { body: [] }, "/orders": "hang" }).cfg;
  assert.equal(reverseSyncGate(await readBrokerList(timedOut, "/positions"), await readBrokerList(timedOut, "/orders")).proceed, false);
});

test("brokerProfit never defaults to zero", () => {
  assert.equal(brokerProfit({ profit: 0 }), 0);
  assert.equal(brokerProfit({ profit: "-3.5" }), -3.5);
  assert.equal(brokerProfit({ profit: NaN }), null);
  assert.equal(brokerProfit({}), null);
  assert.equal(brokerProfit(null), null);
});

test("reconcileBroker: an empty broker and no tracked trades is in sync", () => {
  const r = reconcileBroker([], [], []);
  assert.equal(r.in_sync, true);
  assert.equal(r.signature, "");
  assert.deepEqual([r.broker_positions, r.broker_orders, r.tracked_open_trades], [0, 0, 0]);
});

test("reconcileBroker flags manual positions, stray orders and trades the broker no longer holds", () => {
  const positions = [
    { id: "101", symbol: "XAUUSD", type: "POSITION_TYPE_SELL", volume: 0.01 },
    { id: "202", symbol: "BTCUSD", type: "POSITION_TYPE_BUY", volume: "0.02" },
  ];
  const orders = [{ id: "303", symbol: "XAGUSD", type: "ORDER_TYPE_SELL_LIMIT", volume: 0.01 }];
  const r = reconcileBroker(positions, orders, ["101", "999"]);
  assert.equal(r.in_sync, false);
  assert.deepEqual(r.untracked_positions, [{ id: "202", symbol: "BTCUSD", type: "POSITION_TYPE_BUY", volume: 0.02 }]);
  assert.deepEqual(r.untracked_orders.map((o) => o.id), ["303"]);
  assert.deepEqual(r.missing_at_broker, ["999"]);
  assert.equal(r.signature, "m:999,o:303,p:202");
});

test("reconcileBroker matches ids as strings and its signature ignores order", () => {
  const a = reconcileBroker([{ id: 7 }, { id: 8 }], [], []);
  const b = reconcileBroker([{ id: 8 }, { id: 7 }], [], []);
  assert.equal(a.signature, b.signature);
  assert.equal(reconcileBroker([{ id: 7 }], [], ["7"]).in_sync, true);
});

test("classifyAccountRead: only a 2xx body with positive equity counts", () => {
  assert.deepEqual(classifyAccountRead(200, { equity: 613.2, balance: 700, freeMargin: 590 }),
    { ok: true, equity: 613.2, balance: 700, freeMargin: 590 });
  assert.equal(classifyAccountRead(200, { equity: "613.2" }).ok, true);
  assert.equal(classifyAccountRead(500, { equity: 613 }).ok, false);
  assert.equal(classifyAccountRead(200, { balance: 700 }).ok, false); // never falls back to balance
  assert.equal(classifyAccountRead(200, { equity: 0 }).ok, false);
  assert.equal(classifyAccountRead(200, { equity: null }).ok, false);
  assert.equal(classifyAccountRead(200, []).ok, false);
  assert.equal(classifyAccountRead(200, undefined).ok, false);
});

test("readBrokerAccount: a GET to /account-information; errors and timeouts are not equity", async () => {
  const ok = broker({ "/account-information": { body: { equity: 613, balance: 650 } } });
  const read = await readBrokerAccount(ok.cfg);
  assert.equal(read.ok && read.equity, 613);
  assert.deepEqual(ok.calls, [{ path: "/account-information", method: "GET" }]);
  assert.equal((await readBrokerAccount(broker({ "/account-information": new Error("reset") }).cfg)).ok, false);
  assert.equal((await readBrokerAccount(broker({ "/account-information": "hang" }).cfg)).ok, false);
  assert.equal((await readBrokerAccount(broker({ "/account-information": { status: 503, body: {} } }).cfg)).ok, false);
});
