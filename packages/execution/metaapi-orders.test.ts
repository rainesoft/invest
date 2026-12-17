import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildOrder, clientIdFor, closePosition, isVpsActive, newTradeStatus, parseExecutionProvider, placeOrder, resolveBrokerSymbol,
} from "./metaapi-orders.ts";

const ID = "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b";
const trade = (o: any = {}) => ({
  tradeId: ID, symbol: "XAUUSD", side: "LONG", volume: 0.1, tradeType: "SWING",
  entryPlan: { price: 2400, order_type: "BUY LIMIT" }, stopPlan: { stop: 2390 },
  takeProfit: { tp1: 2410, tp2: 2425, tp3: 2450 }, ...o,
});
const market = { entryPlan: { price: 2400, order_type: "Market" } };

/** Fake MetaApi: routes are matched by path suffix; a thrown Error simulates a dropped connection. */
function broker(routes: Record<string, any>) {
  const calls: { path: string; body: any }[] = [];
  const fetchFn = (async (url: string, init: any) => {
    const path = url.split("/accounts/acc")[1];
    calls.push({ path, body: init.body && JSON.parse(init.body) });
    const r = routes[path];
    if (r instanceof Error) throw r;
    if (r === undefined) return new Response("{}", { status: 404 });
    return new Response(JSON.stringify(r.body ?? r), { status: r.status ?? 200 });
  }) as any;
  return { cfg: { token: "t", accountId: "acc", baseUrl: "https://x", fetchFn }, calls };
}
const done = { numericCode: 10009, stringCode: "TRADE_RETCODE_DONE", orderId: "77" };

test("provider defaults to metaapi and rejects typos", () => {
  assert.equal(parseExecutionProvider(undefined), "metaapi");
  assert.equal(parseExecutionProvider(" VPS "), "vps");
  assert.throws(() => parseExecutionProvider("vsp"));
});

test("a fresh VPS heartbeat is ignored unless vps is selected", () => {
  const now = Date.now();
  const fresh = new Date(now - 5_000).toISOString();
  assert.equal(isVpsActive("metaapi", fresh, now), false);
  assert.equal(isVpsActive("vps", fresh, now), true);
  assert.equal(isVpsActive("vps", new Date(now - 90_000).toISOString(), now), false);
  assert.equal(isVpsActive("vps", null, now), false);
});

test("client id fits MetaApi's 31 character limit", () => {
  assert.ok(clientIdFor(ID).length <= 31);
  assert.notEqual(clientIdFor(ID), clientIdFor(ID.replace("3f2b", "3f2c")));
});

test("broker symbol names", () => {
  assert.equal(resolveBrokerSymbol("XAUUSD", ["XAUUSDm"]), "XAUUSDm");
  assert.equal(resolveBrokerSymbol("NAS100", ["USTEC", "US30"]), "USTEC");
  assert.equal(resolveBrokerSymbol("NAS100", ["EURUSD"]), null);
});

test("limit orders rest at the planned entry; each leg gets its own target", () => {
  const o = buildOrder(trade(), "XAUUSD");
  assert.equal(o.actionType, "ORDER_TYPE_BUY_LIMIT");
  assert.equal(o.openPrice, 2400);
  assert.equal(o.stopLoss, 2390);
  assert.equal(o.takeProfit, 2425);
  assert.equal(buildOrder(trade({ tradeType: "QUICK_EXIT" }), "XAUUSD").takeProfit, 2410);
  assert.equal(buildOrder(trade({ tradeType: "RUNNER" }), "XAUUSD").takeProfit, 2450);
});

test("market orders carry no open price; a wrong-side target is recomputed", () => {
  const o = buildOrder(trade({
    side: "SHORT", entryPlan: { price: 2400, order_type: "SELL MARKET" }, stopPlan: { stop: 2410 },
  }), "XAUUSD");
  assert.equal(o.actionType, "ORDER_TYPE_SELL");
  assert.equal("openPrice" in o, false);
  assert.equal(o.takeProfit, 2380);
});

test("unsafe plans are refused before reaching the broker", async () => {
  const { cfg, calls } = broker({ "/trade": done });
  for (const bad of [
    { stopPlan: {} }, { stopPlan: { stop: 2410 } }, { volume: 0 }, { side: "SHORT", stopPlan: { stop: 2410 } },
  ]) {
    assert.equal((await placeOrder(cfg, trade(bad), ["XAUUSD"])).ok, false);
  }
  assert.equal((await placeOrder(cfg, trade(), ["EURUSD"])).ok, false);
  assert.equal(calls.length, 0);
});

test("HTTP 200 with a broker error is a failure, not an open trade", async () => {
  const { cfg } = broker({ "/trade": { numericCode: 10006, stringCode: "TRADE_RETCODE_REJECT" } });
  const r = await placeOrder(cfg, trade(), ["XAUUSD"]);
  assert.equal(r.ok, false);
  assert.match((r as any).error, /TRADE_RETCODE_REJECT/);
});

test("market fill records the broker's price", async () => {
  const { cfg } = broker({ "/trade": done, "/positions/77": { openPrice: 2400.4 } });
  assert.deepEqual(await placeOrder(cfg, trade(market), ["XAUUSD"]), {
    ok: true, ticket: "77", pending: false, openPrice: 2400.4,
  });
});

test("after a dropped connection the order is looked up, never resent", async () => {
  const { cfg, calls } = broker({
    "/trade": new Error("timeout"), "/positions": [], "/orders": [{ id: "88", clientId: clientIdFor(ID), openPrice: 2400 }],
  });
  assert.deepEqual(await placeOrder(cfg, trade(), ["XAUUSD"]), {
    ok: true, ticket: "88", pending: true, openPrice: null,
  });
  assert.equal(calls.filter((c) => c.path === "/trade").length, 1);
});

test("an order that cannot be found is reported as unconfirmed", async () => {
  const { cfg } = broker({ "/trade": { status: 504, body: {} }, "/positions": [], "/orders": [] });
  const r = await placeOrder(cfg, trade(), ["XAUUSD"]);
  assert.equal(r.ok === false && r.unconfirmed, true);
});

test("closing: rejection is an error, an already closed position is fine", async () => {
  const reject = { numericCode: 10018, stringCode: "TRADE_RETCODE_MARKET_CLOSED" };
  assert.equal((await closePosition(broker({ "/trade": reject, "/positions/9": { id: "9" } }).cfg, "9")).ok, false);
  assert.equal((await closePosition(broker({ "/trade": reject }).cfg, "9")).ok, true);
  assert.equal((await closePosition(broker({ "/trade": done }).cfg, "9")).ok, true);
});

test("only live accounts get a status that leads to a real order", () => {
  assert.equal(newTradeStatus("metaapi", true), "PROCESSING");
  assert.equal(newTradeStatus("vps", true), "VPS_PENDING");
  assert.equal(newTradeStatus("metaapi", false), "PAPER_OPEN");
  assert.equal(newTradeStatus("vps", false), "PAPER_OPEN");
});
