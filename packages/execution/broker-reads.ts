/**
 * Broker reads that drive closes and status changes.
 *
 * Rule: a failed read (network error, timeout, non-OK HTTP reply, or a body
 * that is not what MetaApi returns on success) means "we do not know", never
 * "the broker has nothing" or "profit is zero". Callers act only on a read
 * that succeeded. These helpers only read (GET); they never send a trade.
 */
import type { MetaApiConfig } from "./metaapi-orders.ts";

export type PositionRead =
  | { kind: "open"; position: any }
  | { kind: "not_found" }
  | { kind: "failed"; reason: string };

export type ListRead =
  | { ok: true; items: any[] }
  | { ok: false; reason: string };

/** Classify a `GET /positions/{id}` reply. Only a 404 means the position is gone. */
export function classifyPositionRead(status: number, body: unknown): PositionRead {
  if (status === 404) return { kind: "not_found" };
  if (status < 200 || status > 299) return { kind: "failed", reason: `HTTP ${status}` };
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { kind: "failed", reason: "unexpected response body" };
  }
  if ((body as any).error) return { kind: "failed", reason: `broker error: ${String((body as any).error)}` };
  return { kind: "open", position: body };
}

/** Classify a `GET /positions` or `GET /orders` reply. Only a 2xx array counts. */
export function classifyListRead(status: number, body: unknown): ListRead {
  if (status < 200 || status > 299) return { ok: false, reason: `HTTP ${status}` };
  if (!Array.isArray(body)) return { ok: false, reason: "unexpected response body (not a list)" };
  return { ok: true, items: body };
}

function get(cfg: MetaApiConfig, path: string): Promise<Response> {
  return (cfg.fetchFn ?? fetch)(`${cfg.baseUrl}/users/current/accounts/${cfg.accountId}${path}`, {
    method: "GET",
    headers: { "auth-token": cfg.token },
    signal: AbortSignal.timeout(cfg.timeoutMs ?? 20_000),
  });
}

async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return undefined;
  }
}

/** Read one position. Network errors and timeouts come back as `failed`, never thrown. */
export async function readBrokerPosition(cfg: MetaApiConfig, positionId: string): Promise<PositionRead> {
  try {
    const res = await get(cfg, `/positions/${positionId}`);
    if (res.status === 404) return { kind: "not_found" };
    return classifyPositionRead(res.status, res.ok ? await readJson(res) : undefined);
  } catch (e: any) {
    return { kind: "failed", reason: e?.message ?? String(e) };
  }
}

/** Read every open position or pending order. Errors come back as `ok: false`, never thrown. */
export async function readBrokerList(cfg: MetaApiConfig, path: "/positions" | "/orders"): Promise<ListRead> {
  try {
    const res = await get(cfg, path);
    return classifyListRead(res.status, res.ok ? await readJson(res) : undefined);
  } catch (e: any) {
    return { ok: false, reason: e?.message ?? String(e) };
  }
}

/**
 * Read the account's history deals between two times. Errors come back as `ok: false`, never
 * thrown, and never as an empty list.
 */
export async function readHistoryDeals(cfg: MetaApiConfig, fromIso: string, toIso: string): Promise<ListRead> {
  try {
    const res = await get(cfg, `/history-deals/time/${fromIso}/${toIso}`);
    return classifyListRead(res.status, res.ok ? await readJson(res) : undefined);
  } catch (e: any) {
    return { ok: false, reason: e?.message ?? String(e) };
  }
}

export type AccountRead =
  | { ok: true; equity: number; balance: number | null; freeMargin: number | null }
  | { ok: false; reason: string };

function finiteOrNull(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

/**
 * Classify a `GET /account-information` reply. Only a 2xx object with a positive, finite equity
 * counts: a missing equity never falls back to balance, because sizing must see floating losses.
 */
export function classifyAccountRead(status: number, body: unknown): AccountRead {
  if (status < 200 || status > 299) return { ok: false, reason: `HTTP ${status}` };
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, reason: "unexpected response body" };
  const equity = finiteOrNull((body as any).equity);
  if (equity === null || equity <= 0) return { ok: false, reason: "no positive equity in account information" };
  return { ok: true, equity, balance: finiteOrNull((body as any).balance), freeMargin: finiteOrNull((body as any).freeMargin) };
}

/** Read the broker account's equity. Errors and timeouts come back as `ok: false`, never thrown. */
export async function readBrokerAccount(cfg: MetaApiConfig): Promise<AccountRead> {
  try {
    const res = await get(cfg, "/account-information");
    return classifyAccountRead(res.status, res.ok ? await readJson(res) : undefined);
  } catch (e: any) {
    return { ok: false, reason: e?.message ?? String(e) };
  }
}

/** A position's profit as the broker reported it, or null when it is missing. Never defaults to 0. */
export function brokerProfit(position: any): number | null {
  const raw = position?.profit;
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

export type WeekendDefenseDecision =
  | { action: "skip"; reason: string }
  | { action: "mark_closed" }
  | { action: "close"; profit: number }
  | { action: "breakeven"; profit: number; openPrice: number; takeProfit: number };

/**
 * What Weekend Defense may do with one position, from the broker read alone.
 * A failed or unclear read skips the position: it is never closed on an
 * estimate from cached prices. A missing profit figure is not read as zero.
 */
export function weekendDefenseDecision(read: PositionRead): WeekendDefenseDecision {
  if (read.kind === "failed") return { action: "skip", reason: `broker read failed: ${read.reason}` };
  if (read.kind === "not_found") return { action: "mark_closed" };
  const p = read.position;
  const profit = brokerProfit(p);
  if (profit === null) return { action: "skip", reason: "broker read unclear: position has no profit figure" };
  if (profit <= 0) return { action: "close", profit };
  const openPrice = Number(p?.openPrice);
  if (!Number.isFinite(openPrice) || openPrice <= 0) {
    return { action: "skip", reason: "broker read unclear: position has no open price" };
  }
  // NaN when the broker has no TP; modifyPosition then refuses to send rather than delete it.
  return { action: "breakeven", profit, openPrice, takeProfit: Number(p?.takeProfit) };
}

export type ReverseSyncGate =
  | { proceed: true; positions: any[]; orders: any[] }
  | { proceed: false; reason: string };

/**
 * Reverse sync may change statuses only when both the positions list and the
 * orders list were read. With either missing, a live pending order would look
 * absent and later be marked CLOSED, so the whole pass is skipped.
 */
export function reverseSyncGate(positions: ListRead, orders: ListRead): ReverseSyncGate {
  const failed: string[] = [];
  if (!positions.ok) failed.push(`positions read failed (${positions.reason})`);
  if (!orders.ok) failed.push(`orders read failed (${orders.reason})`);
  if (!positions.ok || !orders.ok) return { proceed: false, reason: failed.join("; ") };
  return { proceed: true, positions: positions.items, orders: orders.items };
}

// ----------------------------------------------------------------------------------------------
// Broker reconciliation (read-only)
// ----------------------------------------------------------------------------------------------

export interface BrokerItemSummary {
  id: string;
  symbol: string | null;
  type: string | null;
  volume: number | null;
}

export interface BrokerReconciliation {
  broker_positions: number;
  broker_orders: number;
  tracked_open_trades: number;
  /** Open at the broker but not in user_trades: manual trades, or ones the platform lost track of. */
  untracked_positions: BrokerItemSummary[];
  untracked_orders: BrokerItemSummary[];
  /** OPEN or PENDING in user_trades but neither a position nor an order at the broker. */
  missing_at_broker: string[];
  in_sync: boolean;
  /** Stable key for the mismatch set, so an unchanged mismatch is not re-reported every sweep. */
  signature: string;
}

function summarize(item: any): BrokerItemSummary {
  const volume = Number(item?.volume);
  return {
    id: String(item?.id),
    symbol: item?.symbol ?? null,
    type: item?.type ?? null,
    volume: Number.isFinite(volume) ? volume : null,
  };
}

/**
 * Compare what the broker holds with what the platform tracks. Pure: the caller reads positions and
 * orders with readBrokerList (and must skip this when either read failed) and passes the
 * meta_api_order_id of every OPEN/PENDING user_trades row.
 */
export function reconcileBroker(positions: any[], orders: any[], trackedIds: Iterable<string>): BrokerReconciliation {
  const tracked = new Set([...trackedIds].map(String));
  const brokerIds = new Set([...positions, ...orders].map((x) => String(x?.id)));
  const untracked_positions = positions.filter((p) => !tracked.has(String(p?.id))).map(summarize);
  const untracked_orders = orders.filter((o) => !tracked.has(String(o?.id))).map(summarize);
  const missing_at_broker = [...tracked].filter((id) => !brokerIds.has(id)).sort();
  const in_sync = untracked_positions.length === 0 && untracked_orders.length === 0 && missing_at_broker.length === 0;
  const signature = [
    ...untracked_positions.map((p) => `p:${p.id}`),
    ...untracked_orders.map((o) => `o:${o.id}`),
    ...missing_at_broker.map((id) => `m:${id}`),
  ].sort().join(",");
  return {
    broker_positions: positions.length,
    broker_orders: orders.length,
    tracked_open_trades: tracked.size,
    untracked_positions,
    untracked_orders,
    missing_at_broker,
    in_sync,
    signature,
  };
}
