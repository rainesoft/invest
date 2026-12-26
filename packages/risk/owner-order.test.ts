// Runs under Node >= 22.18 (`node --test packages/risk/*.test.ts`) and Deno (`deno test`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { METAAPI_CLIENT_ID_PATTERN, METAAPI_ID_COMMENT_MAX, ownerClientId, ownerOrderBody, ownerRiskPct, validateOwnerOrder } from "./owner-order.ts";

const now = new Date("2026-12-23T14:20:00Z");
const sellStop = {
  symbol: "XAUUSD", side: "SELL", order_type: "STOP", volume: 0.01,
  entry: 3580, stop_loss: 3592, take_profit: 3556, expires_at: "2026-12-23T20:00:00Z",
};

test("a valid gold sell stop: $12 at risk on $654 equity is within 3%", () => {
  const v = validateOwnerOrder(sellStop, 654.34, { now });
  assert.equal(v.ok, true);
  if (v.ok) {
    assert.equal(v.order.riskUsd, 12);
    assert.equal(v.order.rewardRisk, 2);
    assert.equal(v.order.kind, "STOP");
  }
});

test("rejects orders without a stop, a target, an expiry, or on the wrong side", () => {
  const bad = (patch: object) => validateOwnerOrder({ ...sellStop, ...patch }, 654.34, { now });
  assert.match((bad({ stop_loss: undefined }) as any).reason, /stop_loss is missing/);
  assert.match((bad({ take_profit: null }) as any).reason, /take_profit is missing/);
  assert.match((bad({ expires_at: undefined }) as any).reason, /must expire/);
  assert.match((bad({ expires_at: "2026-12-25T00:00:00Z" }) as any).reason, /more than 24 hours/);
  assert.match((bad({ expires_at: "2026-12-23T14:00:00Z" }) as any).reason, /in the past/);
  assert.match((bad({ stop_loss: 3570 }) as any).reason, /stop loss must be above/);
  assert.match((bad({ order_type: "MARKET" }) as any).reason, /pending orders only/);
  assert.match((bad({ take_profit: 3575 }) as any).reason, /reward\/risk/);
  assert.match((bad({ symbol: "DOGEUSD" }) as any).reason, /unknown symbol/);
});

test("caps volume and the loss at the stop", () => {
  const bad = (patch: object, eq = 654.34) => validateOwnerOrder({ ...sellStop, ...patch }, eq, { now });
  assert.match((bad({ volume: 0.2 }) as any).reason, /0.01 to 0.1 lots/);
  assert.match((bad({ volume: 0.015 }) as any).reason, /multiple of 0.01/);
  // 0.02 lots x $12 = $24, above 3% of $654.34 ($19.63).
  assert.match((bad({ volume: 0.02 }) as any).reason, /\$24.00, above 3.0% of equity \(\$19.63\)/);
  assert.match((bad({}, 0) as any).reason, /equity is unknown/);
  assert.equal(ownerRiskPct(undefined), 0.03);
  assert.equal(ownerRiskPct("0.5"), 0.05, "never above the 5% ceiling");
  assert.equal(ownerRiskPct("-1"), 0.03);
});

test("builds the MetaApi pending order with both SL and TP and an expiry", () => {
  const v = validateOwnerOrder(sellStop, 654.34, { now });
  assert.ok(v.ok);
  const id = ownerClientId("0f3c2b6e-1a2b-4c5d-9e8f-001122334455");
  assert.equal(id, "RO_0f3c2b6e1a2b_22334455");
  assert.match(id, METAAPI_CLIENT_ID_PATTERN);
  const body = ownerOrderBody((v as any).order, "XAUUSDm", id, 2);
  assert.deepEqual(body, {
    actionType: "ORDER_TYPE_SELL_STOP", symbol: "XAUUSDm", volume: 0.01, openPrice: 3580,
    stopLoss: 3592, stopLossUnits: "ABSOLUTE_PRICE", takeProfit: 3556, takeProfitUnits: "ABSOLUTE_PRICE",
    expiration: { type: "ORDER_TIME_SPECIFIED", time: "2026-12-23T20:00:00.000Z" },
    clientId: id,
  });
  // Same shape as the agents' ids (RI_<12>_<8>), no comment, within MetaApi's 30 characters.
  assert.ok(String(body.clientId).length <= METAAPI_ID_COMMENT_MAX);
  assert.equal("comment" in body, false);
});

test("a JPY cross needs a USDJPY rate and is sized with it", () => {
  const order = { symbol: "GBPJPY", side: "SELL", order_type: "LIMIT", volume: 0.01, entry: 208.55, stop_loss: 209.8, take_profit: 206.12, expires_at: "2026-12-25T10:00:00Z" };
  const at = { now: new Date("2026-12-24T10:40:00Z") };
  assert.equal(validateOwnerOrder(order, 644.02, at).ok, false, "no USDJPY rate");
  const v = validateOwnerOrder(order, 644.02, { ...at, usdjpy: 161.977 });
  assert.ok(v.ok);
  // 1.25 yen x 1,000 GBP = 1,250 JPY = $7.72 at 161.977.
  assert.ok(Math.abs((v as any).order.riskUsd - 7.72) < 0.02);
});

import { ownerCancelTarget } from "./owner-order.ts";

test("owner cancel: only an owner-placed order that is still pending", () => {
  const broker = [
    { id: "648294831", type: "ORDER_TYPE_SELL_LIMIT", symbol: "GBPJPY", volume: 0.01 },
    { id: "700000001", type: "ORDER_TYPE_BUY_LIMIT", symbol: "EURUSD", volume: 0.02 },
  ];
  const placed = ["648294831"];
  const ok = ownerCancelTarget("648294831", placed, broker);
  assert.ok(ok.ok);
  assert.equal((ok as any).order.symbol, "GBPJPY");
  // An order the owner action never placed (an agent's or a manual one) is refused.
  assert.equal(ownerCancelTarget("700000001", placed, broker).ok, false);
  // Gone at the broker: refused, and flagged as gone.
  const gone = ownerCancelTarget("648294831", placed, [broker[1]]);
  assert.equal(gone.ok, false);
  assert.equal((gone as any).gone, true);
  // Not a ticket.
  assert.equal(ownerCancelTarget("RO_abc", placed, broker).ok, false);
  assert.equal(ownerCancelTarget(undefined, placed, broker).ok, false);
});
