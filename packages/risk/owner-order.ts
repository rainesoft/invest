/**
 * The owner's own pending orders on the master broker account (agent-trade action OWNER_ORDER).
 *
 * These are the owner's trades, not the agents': they are not written to user_trades, so the
 * position manager leaves them alone and the drawdown ledger counts them as manual
 * (packages/risk/drawdown-baseline.ts). They still have hard limits in code:
 * - pending orders only (sell/buy limit or stop), with a stop loss and a take profit;
 * - at most OWNER_MAX_LOTS lots;
 * - a loss at the stop of at most `maxRiskPct` of broker equity (default 3%, never above 5%);
 * - a take profit at least as far from entry as the stop;
 * - an expiry no more than 24 hours ahead.
 *
 * Pure functions, tested with `node --test packages/risk/*.test.ts`.
 */
import { CONTRACT_SIZES, pointValueUsd } from "./execution-guards.ts";

export const OWNER_MAX_LOTS = 0.1;
export const OWNER_DEFAULT_RISK_PCT = 0.03;
export const OWNER_RISK_PCT_CEILING = 0.05;
export const OWNER_MAX_EXPIRY_MS = 24 * 3_600_000;

export interface OwnerOrderRequest {
  symbol?: unknown;
  side?: unknown;
  order_type?: unknown;
  volume?: unknown;
  entry?: unknown;
  stop_loss?: unknown;
  take_profit?: unknown;
  expires_at?: unknown;
}

export interface OwnerOrder {
  symbol: string;
  side: "BUY" | "SELL";
  kind: "LIMIT" | "STOP";
  volume: number;
  entry: number;
  stopLoss: number;
  takeProfit: number;
  expiresAt: string;
  riskUsd: number;
  rewardRisk: number;
}

export type OwnerOrderVerdict = { ok: true; order: OwnerOrder } | { ok: false; reason: string };

function finite(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** The risk ceiling to use: a configured value, clamped to (0, 5%]; the default when unset or invalid. */
export function ownerRiskPct(configured: unknown): number {
  const n = finite(configured);
  if (n === null || n <= 0) return OWNER_DEFAULT_RISK_PCT;
  return Math.min(n, OWNER_RISK_PCT_CEILING);
}

/** Check an owner order request against the limits above. `equity` is live broker equity. */
export function validateOwnerOrder(
  req: OwnerOrderRequest,
  equity: number,
  opts: { maxRiskPct?: number; usdjpy?: number | null; now?: Date } = {},
): OwnerOrderVerdict {
  const no = (reason: string): OwnerOrderVerdict => ({ ok: false, reason });
  const symbol = String(req.symbol ?? "").toUpperCase();
  if (!(symbol in CONTRACT_SIZES)) return no(`unknown symbol "${req.symbol}"`);
  const side = String(req.side ?? "").toUpperCase();
  if (side !== "BUY" && side !== "SELL") return no(`side must be BUY or SELL, not "${req.side}"`);
  const kind = String(req.order_type ?? "").toUpperCase();
  if (kind !== "LIMIT" && kind !== "STOP") return no(`order_type must be LIMIT or STOP (pending orders only), not "${req.order_type}"`);

  const volume = finite(req.volume);
  if (volume === null || volume < 0.01 || volume > OWNER_MAX_LOTS + 1e-9) return no(`volume must be 0.01 to ${OWNER_MAX_LOTS} lots`);
  if (Math.abs(volume * 100 - Math.round(volume * 100)) > 1e-6) return no("volume must be a multiple of 0.01 lots");

  const entry = finite(req.entry), sl = finite(req.stop_loss), tp = finite(req.take_profit);
  if (!entry || entry <= 0) return no("entry is missing");
  if (!sl || sl <= 0) return no("stop_loss is missing: every order needs one");
  if (!tp || tp <= 0) return no("take_profit is missing: every order needs one");
  if (side === "SELL" ? !(sl > entry && tp < entry) : !(sl < entry && tp > entry)) {
    return no(`for a ${side} the stop loss must be ${side === "SELL" ? "above" : "below"} entry and the take profit ${side === "SELL" ? "below" : "above"} it`);
  }
  const risk = Math.abs(entry - sl), reward = Math.abs(tp - entry);
  const rewardRisk = reward / risk;
  if (rewardRisk < 1 - 1e-9) return no(`take profit is closer than the stop (reward/risk ${rewardRisk.toFixed(2)}, at least 1.00)`);

  const now = opts.now ?? new Date();
  const expMs = Date.parse(String(req.expires_at ?? ""));
  if (!Number.isFinite(expMs)) return no("expires_at is missing: a pending order must expire");
  if (expMs <= now.getTime()) return no("expires_at is in the past");
  if (expMs - now.getTime() > OWNER_MAX_EXPIRY_MS) return no("expires_at is more than 24 hours ahead");

  const pv = pointValueUsd(symbol, entry, opts.usdjpy ?? null);
  if (pv === null) return no(`cannot value ${symbol} in dollars without a USDJPY price`);
  const riskUsd = Math.round(risk * pv * volume * 100) / 100;
  if (!(equity > 0)) return no("broker equity is unknown");
  const pct = opts.maxRiskPct ?? OWNER_DEFAULT_RISK_PCT;
  const cap = Math.round(equity * pct * 100) / 100;
  if (riskUsd > cap + 1e-9) {
    return no(`loss at the stop is $${riskUsd.toFixed(2)}, above ${(pct * 100).toFixed(1)}% of equity ($${cap.toFixed(2)})`);
  }

  return {
    ok: true,
    order: {
      symbol, side, kind, volume, entry, stopLoss: sl, takeProfit: tp,
      expiresAt: new Date(expMs).toISOString(), riskUsd, rewardRisk: Math.round(rewardRisk * 100) / 100,
    },
  };
}

/**
 * MetaApi validates clientId against its documented format `${strategyId}_${positionId}_${orderId}`
 * (two underscores, alphanumeric parts) and stores it in the order comment, so clientId plus comment
 * may be at most 30 characters. "RO_<12>_<8>" (24 characters, no comment) is the agents' own
 * "RI_<12>_<8>" format with an owner prefix. "RO_<16>" with a comment was rejected twice on 23 Dec
 * ("clientId: Value must match required pattern").
 */
export const METAAPI_ID_COMMENT_MAX = 30;
export const METAAPI_CLIENT_ID_PATTERN = /^[A-Za-z0-9]+_[A-Za-z0-9]+_[A-Za-z0-9]+$/;
export function ownerClientId(nonce: string): string {
  const hex = nonce.replace(/[^a-zA-Z0-9]/g, "");
  return `RO_${hex.slice(0, 12)}_${hex.slice(-8)}`;
}

/** The MetaApi trade request for a validated owner order. */
export function ownerOrderBody(o: OwnerOrder, brokerSymbol: string, clientId: string, decimals: number): Record<string, unknown> {
  const r = (n: number) => Number(n.toFixed(decimals));
  return {
    actionType: `ORDER_TYPE_${o.side}_${o.kind}`,
    symbol: brokerSymbol,
    volume: o.volume,
    openPrice: r(o.entry),
    stopLoss: r(o.stopLoss),
    stopLossUnits: "ABSOLUTE_PRICE",
    takeProfit: r(o.takeProfit),
    takeProfitUnits: "ABSOLUTE_PRICE",
    expiration: { type: "ORDER_TIME_SPECIFIED", time: o.expiresAt },
    clientId,
  };
}

/**
 * OWNER_CANCEL (26 Dec 2026): which pending order the owner may cancel. Only an order that an
 * OWNER_ORDER_PLACED audit row recorded (so never an agent's order or a manual broker order), and
 * only while the broker still lists it as a pending order.
 */
export function ownerCancelTarget(
  orderId: unknown,
  placedTickets: string[],
  brokerOrders: Array<Record<string, any>>,
): { ok: true; order: Record<string, any> } | { ok: false; reason: string; gone?: boolean } {
  const id = String(orderId ?? "").trim();
  if (!/^\d+$/.test(id)) return { ok: false, reason: "order_id must be the broker's numeric order ticket" };
  if (!placedTickets.includes(id)) {
    return { ok: false, reason: `order ${id} was not placed by an owner order, so it is not cancelled here` };
  }
  const order = brokerOrders.find((o) => String(o?.id) === id);
  if (!order) return { ok: false, reason: `order ${id} is no longer pending at the broker`, gone: true };
  return { ok: true, order };
}
