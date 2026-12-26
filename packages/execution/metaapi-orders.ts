// Execution provider switch and MetaApi order placement.
//
//   EXECUTION_PROVIDER=metaapi (default) -> agent-trade sends orders to the broker through MetaApi
//   EXECUTION_PROVIDER=vps               -> agent-trade queues orders for the MT5 VPS EA (vps-poll)
//
// No Deno or Supabase imports, so the order logic is tested with plain `node --test`.

export type ExecutionProvider = "metaapi" | "vps";

/**
 * Status for a new user_trades row. Only accounts with live execution on get a
 * status that leads to a real order, whichever way orders are sent.
 */
export function newTradeStatus(provider: ExecutionProvider, isLive: boolean): "PROCESSING" | "VPS_PENDING" | "PAPER_OPEN" {
  if (!isLive) return "PAPER_OPEN";
  return provider === "vps" ? "VPS_PENDING" : "PROCESSING";
}

/** An unknown value throws: guessing where to send live orders is not safe. */
export function parseExecutionProvider(value: string | undefined | null): ExecutionProvider {
  const v = (value ?? "").trim().toLowerCase();
  if (v === "" || v === "metaapi") return "metaapi";
  if (v === "vps" || v === "mt5_vps") return "vps";
  throw new Error(`Unknown EXECUTION_PROVIDER "${value}" (use "metaapi" or "vps")`);
}

/** The VPS only handles trades when it is selected AND its heartbeat is fresh. */
export function isVpsActive(
  provider: ExecutionProvider,
  lastHeartbeat: string | null | undefined,
  now = Date.now(),
  maxAgeMs = 60_000,
): boolean {
  if (provider !== "vps" || !lastHeartbeat) return false;
  return now - new Date(lastHeartbeat).getTime() < maxAgeMs;
}

export interface MetaApiConfig {
  token: string;
  accountId: string;
  baseUrl: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export interface OrderInput {
  tradeId: string;
  symbol: string;
  side: string;
  volume: number;
  tradeType: string;
  entryPlan: any;
  stopPlan: any;
  takeProfit: any;
  syncTrailingStops?: boolean;
}

export type OrderResult =
  | { ok: true; ticket: string; pending: boolean; openPrice: number | null }
  | { ok: false; error: string; unconfirmed: boolean };

const SUCCESS_CODES = new Set([0, 10008, 10009, 10010, 10025]);

const SYMBOL_ALIASES: Record<string, string[]> = {
  NAS100: ["USTEC", "US100"],
  SPX500: ["US500"],
  GER30: ["DE30", "GER40", "DE40"],
  GER40: ["DE40", "DE30", "GER30"],
  JP225: ["JPN225"],
  US30: ["DJ30", "WS30"],
  UKOIL: ["BRENT"],
  USOIL: ["WTI"],
};

const TWO_DECIMALS = [
  "US30", "NAS100", "SPX500", "GER30", "GER40", "BTCUSD", "ETHUSD", "XAUUSD", "XAGUSD", "UKOIL", "USOIL",
  "AAPL", "MSFT", "NVDA", "AMZN", "TSLA", "META", "GOOGL",
];

export function decimalsFor(symbol: string): number {
  if (TWO_DECIMALS.includes(symbol)) return 2;
  if (symbol === "JP225") return 1;
  if (symbol.endsWith("JPY")) return 3;
  return 5;
}

/** MetaApi allows at most 31 characters, so a 36-character UUID does not fit. */
export function clientIdFor(tradeId: string): string {
  const hex = tradeId.replace(/[^a-zA-Z0-9]/g, "");
  return `RI_${hex.slice(0, 12)}_${hex.slice(-8)}`;
}

/** Find the broker's own name for a symbol, e.g. NAS100 -> USTECm. */
export function resolveBrokerSymbol(symbol: string, available: string[]): string | null {
  const names = new Set(available);
  const candidates = [symbol, ...(SYMBOL_ALIASES[symbol] ?? [])];
  for (const suffix of ["", "m", "_m"]) {
    for (const c of candidates) if (names.has(c + suffix)) return c + suffix;
  }
  return null;
}

/** Build the MetaApi trade request. Throws rather than send an unsafe order. */
export function buildOrder(input: OrderInput, brokerSymbol: string): Record<string, any> {
  const isLong = input.side === "LONG" || input.side === "BUY";
  if (!isLong && input.side !== "SHORT" && input.side !== "SELL") throw new Error(`Unknown side "${input.side}"`);

  const d = decimalsFor(input.symbol);
  const round = (n: number) => Number(n.toFixed(d));
  const entry = Number(
    input.entryPlan?.price || input.entryPlan?.entry_price || input.entryPlan?.limit_price || 0,
  );
  const stop = Number(input.stopPlan?.stop || input.stopPlan?.stop_price || 0);
  const volume = Number(Number(input.volume).toFixed(2));

  if (!(volume > 0)) throw new Error(`Invalid volume ${input.volume}`);
  if (!(entry > 0)) throw new Error("No entry price in the trade plan");
  if (!(stop > 0)) throw new Error("No stop loss in the trade plan");
  if (isLong ? stop >= entry : stop <= entry) {
    throw new Error(`Stop loss ${stop} is on the wrong side of entry ${entry}`);
  }

  const risk = Math.abs(entry - stop);
  const tp = input.takeProfit ?? {};
  const [planned, multiple] = input.tradeType === "RUNNER"
    ? [tp.tp3, 3.5]
    : input.tradeType === "SWING"
    ? [tp.tp2 || tp.tp, 2]
    : input.tradeType === "QUICK_EXIT"
    ? [tp.tp1, 1]
    : [tp.tp || tp.tp2, 2];
  let target = Number(planned || 0);
  if (!(target > 0) || (isLong ? target <= entry : target >= entry)) {
    target = isLong ? entry + risk * multiple : entry - risk * multiple;
  }

  const type = String(input.entryPlan?.order_type ?? "").toUpperCase();
  const planBuys = type.includes("BUY");
  const planSells = type.includes("SELL");
  if ((planBuys && !isLong) || (planSells && isLong)) {
    throw new Error(`Order type "${type}" contradicts side ${input.side}`);
  }
  const kind = type.includes("LIMIT") ? "_LIMIT" : type.includes("STOP") ? "_STOP" : "";

  const order: Record<string, any> = {
    actionType: `ORDER_TYPE_${isLong ? "BUY" : "SELL"}${kind}`,
    symbol: brokerSymbol,
    volume,
    stopLoss: round(stop),
    stopLossUnits: "ABSOLUTE_PRICE",
    takeProfit: round(target),
    takeProfitUnits: "ABSOLUTE_PRICE",
    clientId: clientIdFor(input.tradeId),
  };
  if (kind) order.openPrice = round(entry);

  const atr = Number(input.stopPlan?.atr || 0);
  if (input.tradeType === "RUNNER" && input.syncTrailingStops && atr > 0) {
    const distance = atr * 2 > risk * 2 ? risk * 1.5 : atr * 2;
    order.trailingStopLoss = { distance: { distance: Number(distance.toFixed(5)), units: "RELATIVE_PRICE" } };
  }
  return order;
}

function request(cfg: MetaApiConfig, path: string, init: RequestInit = {}): Promise<Response> {
  return (cfg.fetchFn ?? fetch)(`${cfg.baseUrl}/users/current/accounts/${cfg.accountId}${path}`, {
    ...init,
    headers: { "auth-token": cfg.token, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(cfg.timeoutMs ?? 20_000),
  });
}

/** Names of every symbol the broker account offers. */
export async function fetchBrokerSymbols(cfg: MetaApiConfig): Promise<string[]> {
  const res = await request(cfg, "/symbols");
  if (!res.ok) throw new Error(`MetaApi symbols request failed (HTTP ${res.status})`);
  return await res.json();
}

/** MetaApi reports broker rejections as HTTP 200, so the body must be checked too. */
async function sendTrade(cfg: MetaApiConfig, body: Record<string, any>): Promise<{ data?: any; error?: string }> {
  const res = await request(cfg, "/trade", { method: "POST", body: JSON.stringify(body) });
  const text = await res.text();
  if (res.status >= 500) throw new Error(`MetaApi HTTP ${res.status}`); // the order may still have gone through
  if (!res.ok) return { error: `MetaApi HTTP ${res.status}: ${text.slice(0, 300)}` };
  const data = JSON.parse(text);
  if (!SUCCESS_CODES.has(Number(data.numericCode))) {
    return { error: `Broker rejected: ${data.stringCode ?? data.numericCode} ${data.message ?? ""}`.trim() };
  }
  return { data };
}

/** After an unclear response, look for the order by its client id instead of resending it. */
async function findByClientId(cfg: MetaApiConfig, clientId: string) {
  for (const path of ["/positions", "/orders"]) {
    const res = await request(cfg, path);
    if (!res.ok) continue;
    const hit = (await res.json()).find((x: any) => x.clientId === clientId);
    if (hit) {
      return { ticket: String(hit.id), pending: path === "/orders", openPrice: Number(hit.openPrice) || null };
    }
  }
  return null;
}

/** Send one order. Never retries, because a retry could open the trade twice. */
export async function placeOrder(
  cfg: MetaApiConfig,
  input: OrderInput,
  brokerSymbols: string[],
): Promise<OrderResult> {
  let order: Record<string, any>;
  try {
    const brokerSymbol = resolveBrokerSymbol(input.symbol, brokerSymbols);
    if (!brokerSymbol) throw new Error(`Broker account does not offer ${input.symbol}`);
    order = buildOrder(input, brokerSymbol);
  } catch (e: any) {
    return { ok: false, error: e.message, unconfirmed: false };
  }

  const pending = "openPrice" in order;
  let why = "MetaApi returned no order id";
  try {
    const { data, error } = await sendTrade(cfg, order);
    if (error) return { ok: false, error, unconfirmed: false };
    const ticket = pending ? data.orderId : data.positionId || data.orderId;
    if (ticket) {
      let openPrice: number | null = null;
      if (!pending) {
        openPrice = Number(input.entryPlan?.price || input.entryPlan?.entry_price) || null;
        try {
          const res = await request(cfg, `/positions/${ticket}`);
          if (res.ok) openPrice = Number((await res.json()).openPrice) || openPrice;
        } catch { /* keep the planned price; exness-history-sync corrects it from the deal */ }
      }
      return { ok: true, ticket: String(ticket), pending, openPrice };
    }
  } catch (e: any) {
    why = e.message;
  }

  try {
    const found = await findByClientId(cfg, order.clientId);
    if (found) {
      return { ok: true, ...found, openPrice: found.pending ? null : found.openPrice };
    }
  } catch { /* reported as unconfirmed below */ }
  return { ok: false, error: `UNCONFIRMED, check the broker account (${order.clientId}): ${why}`, unconfirmed: true };
}

/** Close a position. An already-closed position counts as closed. */
/**
 * Send a trade request that was built and checked elsewhere (the owner's pending orders). Like
 * placeOrder it never retries: after an unclear reply it looks for the order by its client id.
 */
export async function placeRawOrder(cfg: MetaApiConfig, body: Record<string, any>): Promise<OrderResult> {
  const pending = "openPrice" in body;
  let why = "MetaApi returned no order id";
  try {
    const { data, error } = await sendTrade(cfg, body);
    if (error) return { ok: false, error, unconfirmed: false };
    const ticket = pending ? data.orderId : data.positionId || data.orderId;
    if (ticket) return { ok: true, ticket: String(ticket), pending, openPrice: null };
  } catch (e: any) {
    why = e.message;
  }
  try {
    const found = await findByClientId(cfg, String(body.clientId));
    if (found) return { ok: true, ...found };
  } catch { /* reported as unconfirmed below */ }
  return { ok: false, error: `UNCONFIRMED, check the broker account (${body.clientId}): ${why}`, unconfirmed: true };
}

/**
 * Cancel a pending order. Success when MetaApi accepts ORDER_CANCEL, or when the order is already
 * gone (404 on GET /orders/{id}). A 5xx is re-checked the same way before it counts as a failure.
 */
export async function cancelPendingOrder(cfg: MetaApiConfig, orderId: string): Promise<{ ok: boolean; alreadyGone?: boolean; error?: string }> {
  let why = "";
  try {
    const { error } = await sendTrade(cfg, { actionType: "ORDER_CANCEL", orderId });
    if (!error) return { ok: true };
    why = error;
  } catch (e: any) {
    why = e.message;
  }
  try {
    const res = await request(cfg, `/orders/${orderId}`);
    if (res.status === 404) return { ok: true, alreadyGone: true };
  } catch { /* reported below */ }
  return { ok: false, error: why || "cancel not confirmed" };
}

export async function closePosition(cfg: MetaApiConfig, positionId: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const { error } = await sendTrade(cfg, { actionType: "POSITION_CLOSE_ID", positionId });
    if (!error) return { ok: true };
    const res = await request(cfg, `/positions/${positionId}`);
    if (res.status === 404) return { ok: true };
    return { ok: false, error };
  } catch (e: any) {
    return { ok: false, error: e.message };
  }
}

/**
 * Modify a position's stop loss and take profit. MetaApi replaces both on every
 * POSITION_MODIFY, so a payload without takeProfit deletes the broker TP.
 * This refuses to send unless both values are finite positive numbers.
 */
export async function modifyPosition(
  cfg: MetaApiConfig,
  positionId: string,
  stopLoss: number,
  takeProfit: number,
): Promise<{ ok: boolean; error?: string }> {
  if (!Number.isFinite(stopLoss) || stopLoss <= 0 || !Number.isFinite(takeProfit) || takeProfit <= 0) {
    return { ok: false, error: `Refusing POSITION_MODIFY without a valid stopLoss and takeProfit (sl=${stopLoss}, tp=${takeProfit})` };
  }
  try {
    const { error } = await sendTrade(cfg, { actionType: "POSITION_MODIFY", positionId, stopLoss, takeProfit });
    return error ? { ok: false, error } : { ok: true };
  } catch (e: any) {
    return { ok: false, error: e.message };
  }
}

/** Fetch one open position, or null when the broker no longer has it. */
export async function getPosition(cfg: MetaApiConfig, positionId: string): Promise<any | null> {
  const res = await request(cfg, `/positions/${positionId}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`MetaApi position lookup failed (HTTP ${res.status})`);
  return await res.json();
}
