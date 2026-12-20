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
