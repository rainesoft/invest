import { createClient } from "npm:@supabase/supabase-js@2.108.2";
import { isInternalRequest, isServiceRoleRequest, unauthorized } from "../_shared/auth.ts";
import { fetchWithTimeout } from "../_shared/http.ts";
import { tryNormalizeSide } from "../../../packages/core/side.ts";
import { isRiskWithinCap, roundLots, splitLegs, validateStopLoss } from "../../../packages/risk/sizing.ts";
import { pointValueUsdPerLot, type ConversionRates } from "../../../packages/core/instruments.ts";
import { deterministicUuid } from "../../../packages/core/ids.ts";
import { makeClientOrderId } from "../../../packages/execution/index.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const TG_TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
const TG_CHAT = Deno.env.get("TELEGRAM_CHAT_ID") ?? "";

const META_API_TOKEN = Deno.env.get("META_API_TOKEN");
const META_API_ACCOUNT_ID = Deno.env.get("META_API_ACCOUNT_ID");
const META_API_BASE_URL = Deno.env.get("META_API_BASE_URL") || "https://mt-client-api-v1.london.agiliumtrade.ai";

interface WebhookPayload {
  type?: "INSERT" | "UPDATE";
  table?: "trade_opportunities";
  record?: any;
  old_record?: any;
  action?: "MANUAL_EXECUTION" | "RUNNER_HANDOFF" | "MANAGE_POSITIONS" | "WEEKEND_DEFENSE" | "AUTO_EJECT" | "MODIFY_ORDER" | "EXECUTE_PENDING" | "PROCESS_RETRIES";
  user_id?: string;
  opportunity_id?: string;
  /** Admin user id that requested a MANUAL_EXECUTION (verified server-side by the Next.js app). */
  requested_by?: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Statuses a signal may be manually executed from. Terminal states (REJECTED/WON/LOST/EXPIRED/...) are never re-opened. */
const MANUAL_EXECUTABLE_STATUSES = ["PENDING_APPROVAL", "PUBLISHED", "APPROVED"];
/** Statuses for which an AUTO_EJECT request may flatten the signal's trades. */
const EJECTABLE_SIGNAL_STATUSES = ["REJECTED", "WON", "LOST", "EXPIRED"];
/** Status the opportunity is claimed into while fanning out (allowed by trade_opportunities_status_check). */
const IN_PROGRESS_STATUS = "ACTIVE";

const METAAPI_TIMEOUT_MS = 15_000;
const METAAPI_ORDER_TIMEOUT_MS = 30_000;
const METAAPI_SUCCESS_CODES = new Set([0, 10008, 10009, 10010]);

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

interface AuditEntry {
  actor_type: string;
  actor_id?: string;
  action: string;
  entity_type?: string;
  entity_id?: string;
  payload_json?: Record<string, unknown>;
}

async function computeHash(input: string) {
  const data = new TextEncoder().encode(input);
  const buf = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function insertAuditLog(supabase: any, entry: AuditEntry) {
  try {
    const { data: last } = await supabase
      .from("audit_log")
      .select("hash")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    const prevHash = last?.hash ?? "";
    const hash = await computeHash(prevHash + JSON.stringify(entry));

    const cleanEntry: any = { ...entry, hash };
    if (cleanEntry.entity_id && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanEntry.entity_id)) {
      delete cleanEntry.entity_id;
    }
    if (cleanEntry.actor_id && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanEntry.actor_id)) {
      delete cleanEntry.actor_id;
    }

    await supabase.from("audit_log").insert(cleanEntry);
  } catch (err) {
    console.error("[Audit Log] Failed to insert audit log:", err);
  }
}

async function isAutoTradingEnabled(supabase: any): Promise<boolean> {
  try {
    const { data, error } = await supabase
      .from("system_settings")
      .select("value")
      .eq("key", "auto_trading_enabled")
      .single();
    // Fail closed: if the kill switch cannot be read, block new entries (defensive actions still run).
    if (error || !data) {
      console.error("[Agent Guard] auto_trading_enabled unavailable; treating auto-trading as DISABLED.", error?.message ?? "row missing");
      return false;
    }
    return data.value === true || data.value === "true";
  } catch (err) {
    console.error("[Agent Guard] Failed to read auto_trading_enabled; treating auto-trading as DISABLED.", err);
    return false;
  }
}

/**
 * POST a trade action (close/cancel/modify/place) to MetaAPI. Never throws.
 * `ok` is true only for a 2xx response whose body (when present) carries a success code,
 * so callers can safely gate DB state changes (e.g. CLOSED) on it.
 */
async function metaApiTrade(
  body: Record<string, unknown>,
  timeoutMs = METAAPI_TIMEOUT_MS,
): Promise<{ ok: boolean; status: number; detail: string; data?: any }> {
  if (!META_API_TOKEN || !META_API_ACCOUNT_ID) {
    return { ok: false, status: 0, detail: "MetaAPI credentials missing" };
  }
  try {
    const res = await fetchWithTimeout(`${META_API_BASE_URL}/users/current/accounts/${META_API_ACCOUNT_ID}/trade`, {
      method: "POST",
      headers: { "auth-token": META_API_TOKEN, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }, timeoutMs);
    const text = await res.text().catch(() => "");
    if (!res.ok) return { ok: false, status: res.status, detail: text };
    let data: any = undefined;
    try { data = text ? JSON.parse(text) : undefined; } catch { /* non-JSON 2xx body */ }
    const code = data?.numericCode;
    if (typeof code === "number" && !METAAPI_SUCCESS_CODES.has(code)) {
      return { ok: false, status: res.status, detail: `${data?.stringCode ?? code}: ${data?.message ?? text}`, data };
    }
    return { ok: true, status: res.status, detail: "", data };
  } catch (err: any) {
    return { ok: false, status: 0, detail: err?.message || String(err) };
  }
}

/** Records a failed broker call; the DB row is intentionally left untouched so the next sweep retries it. */
async function auditBrokerFailure(supabase: any, context: string, request: Record<string, unknown>, result: { status: number; detail: string }) {
  console.error(`[Broker] ${context} failed (HTTP ${result.status}): ${result.detail}`);
  await insertAuditLog(supabase, {
    actor_type: "SYSTEM",
    action: "BROKER_CALL_FAILED",
    entity_type: "order",
    payload_json: { context, request, status: result.status, detail: (result.detail || "").slice(0, 500) },
  });
}

function isCrypto(symbol: string): boolean {
  if (!symbol) return false;
  const upper = symbol.toUpperCase();
  const cryptoBases = ["BTC", "ETH", "SOL", "XRP", "DOGE", "LTC", "ADA"];
  return cryptoBases.some(c => upper.startsWith(c)) || upper.endsWith("USDT");
}

function isUsEquity(symbol: string): boolean {
  if (!symbol) return false;
  const upper = symbol.toUpperCase();
  const equities = ["AAPL", "MSFT", "NVDA", "AMZN", "TSLA", "META", "GOOGL", "GOOG", "NFLX", "AMD"];
  return equities.includes(upper);
}

function isCommodity(symbol: string): boolean {
  if (!symbol) return false;
  const upper = symbol.toUpperCase();
  return ["XAUUSD", "XAGUSD", "UKOIL", "USOIL"].includes(upper);
}

function isIndex(symbol: string): boolean {
  if (!symbol) return false;
  const upper = symbol.toUpperCase();
  return ["US30", "NAS100", "USTEC", "SPX500", "US500", "GER30", "GER40", "DE30", "JP225"].includes(upper);
}

function isAsianOrPacificAsset(symbol: string): boolean {
  if (!symbol) return false;
  const upper = symbol.toUpperCase();
  if (isCrypto(upper)) return true;
  const asianKeywords = ["JPY", "AUD", "NZD", "JP225", "NIKKEI", "HK50", "CHINA50"];
  return asianKeywords.some(k => upper.includes(k));
}

function isMarketOpen(symbol: string): boolean {
  if (!symbol) return false;
  const upper = symbol.toUpperCase();

  // 1. Crypto is 24/7/365
  if (isCrypto(upper)) return true;

  const now = new Date();
  const day = now.getUTCDay();
  const hour = now.getUTCHours();
  const minute = now.getUTCMinutes();
  const totalMinutes = hour * 60 + minute;

  // 2. Saturday is completely closed
  if (day === 6) return false;

  // 3. US Equities (Monday - Friday 13:35 UTC to 19:55 UTC)
  if (isUsEquity(upper)) {
    if (day === 0 || day === 6) return false;
    return totalMinutes >= 815 && totalMinutes <= 1195;
  }

  // 4. Commodities (XAUUSD, XAGUSD, UKOIL, USOIL)
  if (isCommodity(upper)) {
    if (day === 5 && totalMinutes >= 1260) return false; // Closes Friday 21:00 UTC
    if (day === 0 && totalMinutes < 1380) return false;  // Opens Sunday 23:00 UTC
    if (day >= 1 && day <= 4 && totalMinutes >= 1260 && totalMinutes < 1335) return false; // Daily rollover
    return true;
  }

  // 5. Equity Indices
  if (isIndex(upper)) {
    if (day === 5 && totalMinutes >= 1260) return false; // Closes Friday 21:00 UTC
    if (day === 0 && totalMinutes < 1380) return false;  // Closed until Sunday 23:00 UTC
    if (day >= 1 && day <= 4 && totalMinutes >= 1275 && totalMinutes < 1335) return false; // Daily rollover
    return true;
  }

  // 6. Forex (Standard 24/5)
  if (day === 5 && totalMinutes >= 1260) return false; // Closes Friday 21:00 UTC
  if (day === 0 && totalMinutes < 1325) return false;  // Opens Sunday 22:05 UTC
  if (day >= 1 && day <= 4 && totalMinutes >= 1315 && totalMinutes < 1325) return false; // Daily rollover

  return true;
}

const SPREAD_BUFFERS: Record<string, number> = {
  XAGUSD: 0.05, XAUUSD: 0.50, UKOIL: 0.05, BTCUSD: 25, ETHUSD: 2.0,
  EURUSD: 0.0003, GBPUSD: 0.0003, USDJPY: 0.03, US30: 5, NAS100: 5,
  AUDUSD: 0.0003, NZDUSD: 0.0003, EURJPY: 0.03, GBPJPY: 0.03,
  JP225: 15, AAPL: 0.15, MSFT: 0.25, NVDA: 0.20, AMZN: 0.20, TSLA: 0.30, META: 0.35, GOOGL: 0.20,
};

const MIN_DISTANCES: Record<string, number> = {
  XAGUSD: 0.30, XAUUSD: 2.00, UKOIL: 0.30, BTCUSD: 150, ETHUSD: 15.0,
  EURUSD: 0.0010, GBPUSD: 0.0010, USDJPY: 0.15, US30: 30, NAS100: 30,
  AUDUSD: 0.0010, NZDUSD: 0.0020, EURJPY: 0.15, GBPJPY: 0.15,
  JP225: 150, AAPL: 1.50, MSFT: 2.00, NVDA: 1.50, AMZN: 1.50, TSLA: 2.50, META: 3.00, GOOGL: 1.50,
};

async function fetchRecentBars(supabase: any, symbol: string, limit = 50) {
  try {
    const { data } = await supabase
      .from("market_data_pti")
      .select("ts, o, h, l, c, v")
      .eq("symbol", symbol)
      .order("ts", { ascending: false })
      .limit(limit);
    if (!data || data.length === 0) return [];
    return data.reverse().map((b: any) => ({
      t: b.ts,
      o: Number(b.o),
      h: Number(b.h),
      l: Number(b.l),
      c: Number(b.c),
      v: Number(b.v) || 1
    }));
  } catch {
    return [];
  }
}

function computeAtr14(highs: number[], lows: number[], closes: number[]): number {
  if (!highs || !lows || !closes || highs.length < 2) return 0;
  const trs: number[] = [];
  for (let i = 1; i < highs.length; i++) {
    const tr = Math.max(
      highs[i] - lows[i],
      Math.abs(highs[i] - closes[i - 1]),
      Math.abs(lows[i] - closes[i - 1])
    );
    trs.push(tr);
  }
  if (trs.length === 0) return 0;
  if (trs.length < 14) {
    return Number((trs.reduce((s, v) => s + v, 0) / trs.length).toFixed(5));
  }
  let atr = trs.slice(0, 14).reduce((sum, val) => sum + val, 0) / 14;
  for (let i = 14; i < trs.length; i++) {
    atr = (atr * 13 + trs[i]) / 14;
  }
  return Number(atr.toFixed(5));
}

async function notifyTelegram(htmlText: string) {
  if (!TG_TOKEN || !TG_CHAT) return;
  try {
    const url = `https://api.telegram.org/bot${TG_TOKEN}/sendMessage`;
    await fetchWithTimeout(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: TG_CHAT, text: htmlText, parse_mode: "HTML", disable_web_page_preview: true }),
    });
  } catch (e) {
    console.error("[Agent Trade] Telegram dispatch failed:", e);
  }
}

// --- NEWS DEFENSE SHIELD & PRE-EVENT RISK MANAGEMENT ---
const CURRENCY_IMPACT_MAP: Record<string, string[]> = {
  USD: ["EURUSD", "GBPUSD", "USDJPY", "AUDUSD", "USDCAD", "USDCHF", "NZDUSD", "XAUUSD", "XAGUSD", "US30", "NAS100", "SPX500"],
  GBP: ["GBPUSD", "GBPJPY", "EURGBP", "GBPAUD", "GBPCAD", "GBPCHF"],
  EUR: ["EURUSD", "EURJPY", "EURGBP", "EURAUD", "EURCAD", "EURCHF"],
  CAD: ["USDCAD", "CADJPY", "EURCAD", "GBPCAD"],
  JPY: ["USDJPY", "EURJPY", "GBPJPY", "AUDJPY", "CADJPY"],
  AUD: ["AUDUSD", "AUDJPY", "EURAUD", "GBPAUD", "AUDCAD", "AUDNZD"],
  NZD: ["NZDUSD", "NZDJPY", "EURNZD", "GBPNZD", "AUDNZD"],
  CHF: ["USDCHF", "EURCHF", "GBPCHF"],
};

async function evaluateNewsDefenseShield(
  supabase: any,
  openTrades: any[],
  pendingOrdersMap: Map<string, any>,
  isVpsAlive: boolean
) {
  try {
    const { data: oracleRow } = await supabase
      .from("system_settings")
      .select("value")
      .eq("key", "macro_oracle_context")
      .maybeSingle();

    const events = Array.isArray(oracleRow?.value) ? oracleRow.value : [];
    if (events.length === 0) return;

    const now = Date.now();
    const imminentEvents = events.filter((e: any) => {
      if (e.impact !== "High" || !e.date) return false;
      const eventTime = new Date(e.date).getTime();
      const diffMins = (eventTime - now) / 60000;
      return diffMins >= -5 && diffMins <= 25;
    });

    if (imminentEvents.length === 0) return;

    const { data: masterSettings } = await supabase
      .from("user_risk_settings")
      .select("news_shield_enabled, news_auto_flatten_enabled, news_cancel_pending_orders, news_alert_minutes_before")
      .eq("is_master_account", true)
      .maybeSingle();

    const isShieldEnabled = masterSettings?.news_shield_enabled !== false;
    if (!isShieldEnabled) return;

    const autoFlatten = masterSettings?.news_auto_flatten_enabled === true;
    const cancelPending = masterSettings?.news_cancel_pending_orders !== false;
    const alertMinutesBefore = Number(masterSettings?.news_alert_minutes_before) || 15;

    const { data: alertCacheRow } = await supabase
      .from("system_settings")
      .select("value")
      .eq("key", "macro_shield_processed_alerts")
      .maybeSingle();

    let processedAlerts: string[] = Array.isArray(alertCacheRow?.value) ? alertCacheRow.value : [];
    const alertSet = new Set(processedAlerts);

    for (const event of imminentEvents) {
      const eventTime = new Date(event.date).getTime();
      const diffMins = (eventTime - now) / 60000;
      const eventId = `[NEWS_SHIELD:${event.country}_${(event.title || "").replace(/\s+/g, '_')}_${event.date}]`;
      const affectedSymbols = CURRENCY_IMPACT_MAP[event.country] || [];

      if (affectedSymbols.length === 0) continue;

      // STAGE 1: Pre-News Warning Alert (T - 15m to T - 5m)
      if (diffMins > 0 && diffMins <= (alertMinutesBefore + 5) && !alertSet.has(eventId)) {
        const exposedTrades = (openTrades || []).filter((t: any) => affectedSymbols.includes(t.symbol) && t.status === "OPEN");
        const exposedPendingOrders = Array.from(pendingOrdersMap.values()).filter((ord: any) => affectedSymbols.includes(ord.symbol));

        let tradeDetailsHtml = "";
        if (exposedTrades.length > 0) {
          tradeDetailsHtml = "\n\n<b>⚠️ Live Open Positions Detected:</b>\n" +
            exposedTrades.map((t: any) => `• <b>${t.symbol}</b> (${t.side}) - Ticket: <code>${t.meta_api_order_id || t.id}</code>`).join("\n");
        }
        if (exposedPendingOrders.length > 0) {
          tradeDetailsHtml += "\n\n<b>⏳ Resting Limit/Stop Orders:</b>\n" +
            exposedPendingOrders.map((ord: any) => `• <b>${ord.symbol}</b> (${ord.type}) @ ${ord.openPrice || ord.limitPrice}`).join("\n");
        }
        if (!tradeDetailsHtml) {
          tradeDetailsHtml = "\n\n<i>No active positions exposed on this currency.</i>";
        }

        const scheduledTimeStr = new Date(event.date).toLocaleTimeString("en-US", { timeZone: "UTC", hour: "2-digit", minute: "2-digit" });
        const alertCard = [
          `🚨 <b>PRE-NEWS SHIELD ALERT</b> | <b>${event.country} HIGH IMPACT</b>`,
          `━━━━━━━━━━━━━━━━━━━━━`,
          `📰 <b>Event:</b> ${event.title}`,
          `⏰ <b>Scheduled In:</b> <code>${Math.max(1, Math.round(diffMins))} minutes</code> (${scheduledTimeStr} UTC)`,
          `📊 <b>Forecast:</b> ${event.forecast || "N/A"} | <b>Previous:</b> ${event.previous || "N/A"}`,
          tradeDetailsHtml,
          ``,
          `🛡️ <b>Shield Actions Active:</b>`,
          `• <code>VOLATILITY_LOCKOUT</code> active (AI entries blocked)`,
          cancelPending ? `• Resting limit orders will be canceled at T-5m` : `• Resting limit order cancel disabled`,
          autoFlatten ? `• Live positions will be auto-flattened at T-5m` : `• Live positions NOT auto-closed (Manual Risk Mode)`
        ].join("\n");

        await notifyTelegram(alertCard);

        // Inject VOLATILITY_LOCKOUT for affected symbols (expires in 15 mins post-event)
        for (const sym of affectedSymbols) {
          await supabase.from("market_context").insert({
            symbol: sym,
            agent_persona: "MACRO_SHIELD",
            timeframe: "M1",
            macro_bias: "VOLATILITY_LOCKOUT",
            narrative: `Pre-News Lockout: ${event.title} (${event.country}) scheduled at ${scheduledTimeStr} UTC`,
            expires_at: new Date(eventTime + 15 * 60 * 1000).toISOString(),
            trace_id: crypto.randomUUID()
          });
        }

        alertSet.add(eventId);
        processedAlerts = [eventId, ...processedAlerts].slice(0, 100);
        await supabase.from("system_settings").upsert({
          key: "macro_shield_processed_alerts",
          value: processedAlerts,
          updated_at: new Date().toISOString()
        });

        await insertAuditLog(supabase, {
          actor_type: "SYSTEM",
          action: "NEWS_SHIELD_ALERT",
          payload_json: {
            event: event.title,
            country: event.country,
            diff_mins: diffMins,
            affected_symbols: affectedSymbols,
            exposed_trades_count: exposedTrades.length,
            exposed_orders_count: exposedPendingOrders.length
          }
        });
      }

      // STAGE 2: T - 5m Pre-Spike Execution Gate
      if (diffMins <= 5 && diffMins >= -2) {
        // 1. Cancel resting pending orders on affected symbols
        if (cancelPending && META_API_TOKEN && META_API_ACCOUNT_ID) {
          for (const [ordId, ord] of pendingOrdersMap.entries()) {
            if (affectedSymbols.includes(ord.symbol)) {
              console.log(`[News Shield] Cancelling resting order ${ordId} (${ord.symbol}) ahead of ${event.title}...`);
              try {
                const cancelReq = { actionType: "ORDER_CANCEL", orderId: ordId };
                const cancelRes = await metaApiTrade(cancelReq);
                if (cancelRes.ok) {
                  await supabase.from("user_trades")
                    .update({ status: "CLOSED", error_message: `Pre-News Shield: Cancelled ahead of ${event.title}` })
                    .eq("meta_api_order_id", ordId);
                  pendingOrdersMap.delete(ordId);
                } else {
                  await auditBrokerFailure(supabase, `News Shield cancel ${ordId}`, cancelReq, cancelRes);
                }
              } catch (err: any) {
                console.error(`[News Shield] Error cancelling order ${ordId}:`, err);
              }
            }
          }
        }

        // 2. Optional Auto-Flatten open market positions
        if (autoFlatten && (openTrades || []).length > 0) {
          const matchingTrades = openTrades.filter((t: any) => affectedSymbols.includes(t.symbol) && t.status === "OPEN");
          for (const trade of matchingTrades) {
            const orderId = trade.meta_api_order_id;
            if (!orderId) continue;
            console.log(`[News Shield] Auto-Flattening position ${orderId} (${trade.symbol}) ahead of ${event.title}...`);
            try {
              if (isVpsAlive) {
                await supabase.from("user_trades")
                  .update({ status: "VPS_CLOSE", error_message: `Pre-News Auto-Flatten: ${event.title}` })
                  .eq("meta_api_order_id", orderId);
              } else if (META_API_TOKEN && META_API_ACCOUNT_ID) {
                const closeReq = { actionType: "POSITION_CLOSE_ID", positionId: orderId };
                const closeRes = await metaApiTrade(closeReq);
                if (!closeRes.ok) {
                  await auditBrokerFailure(supabase, `News Shield flatten ${orderId}`, closeReq, closeRes);
                  continue;
                }
                await supabase.from("user_trades")
                  .update({ status: "CLOSED", error_message: `Pre-News Auto-Flatten: ${event.title}` })
                  .eq("meta_api_order_id", orderId);
              }

              await insertAuditLog(supabase, {
                actor_type: "SYSTEM",
                action: "NEWS_PRE_EVENT_FLATTEN",
                payload_json: {
                  event: event.title,
                  symbol: trade.symbol,
                  order_id: orderId,
                  side: trade.side
                }
              });
            } catch (err: any) {
              console.error(`[News Shield] Error flattening position ${orderId}:`, err);
            }
          }
        }
      }
    }
  } catch (err: any) {
    console.error("[News Shield] Execution error:", err);
  }
}

async function executePendingOrders(supabase: any) {
  const { data: pendingTrades, error: fetchError } = await supabase
    .from("user_trades")
    .select(`
      id,
      user_id,
      opportunity_id,
      symbol,
      side,
      volume,
      trade_type,
      created_at,
      trade_opportunities (
        entry_plan_json,
        stop_plan_json,
        take_profit_json
      )
    `)
    .eq("status", "PENDING");

  if (fetchError || !pendingTrades || pendingTrades.length === 0) {
    return { status: "success", message: "No pending orders", executed: 0 };
  }

  // Safely fetch user risk settings without relying on unconstrained PostgREST joins
  const userIds = Array.from(new Set(pendingTrades.map((t: any) => t.user_id).filter(Boolean)));
  let settingsMap = new Map<string, any>();
  if (userIds.length > 0) {
    const { data: userSettings } = await supabase
      .from("user_risk_settings")
      .select("user_id, sync_trailing_stops, is_live_execution_enabled, vps_last_heartbeat, active_broker")
      .in("user_id", userIds);
    if (userSettings) {
      settingsMap = new Map(userSettings.map((s: any) => [s.user_id, s]));
    }
  }

  for (const trade of pendingTrades) {
    trade.user_risk_settings = settingsMap.get(trade.user_id) || {};
  }

  const baseUrl = Deno.env.get("META_API_BASE_URL") || "https://mt-client-api-v1.london.agiliumtrade.ai";
  const groupedBySymbol = pendingTrades.reduce((acc: any, trade: any) => {
    acc[trade.symbol] = acc[trade.symbol] || [];
    acc[trade.symbol].push(trade);
    return acc;
  }, {});

  let executedCount = 0;

  for (const symbol in groupedBySymbol) {
    // Guard: Volatility & Velocity Lockout (Pre/Post-News Protection & Flash-Fill Breaker)
    const { data: lockout } = await supabase
      .from("market_context")
      .select("id, macro_bias, expires_at")
      .in("symbol", [symbol, "GLOBAL"])
      .in("macro_bias", ["VOLATILITY_LOCKOUT", "VELOCITY_LOCKOUT"])
      .gt("expires_at", new Date().toISOString())
      .limit(1);

    if (lockout && lockout.length > 0) {
      console.log(`[Agent Trade] Skipping pending order execution for ${symbol} due to active ${lockout[0].macro_bias} (expires ${lockout[0].expires_at}).`);
      continue;
    }

    const bars = await fetchRecentBars(supabase, symbol, 1);
    if (bars.length === 0) continue;
    const currentPrice = bars[0].c;
    const tradesForSymbol = groupedBySymbol[symbol];

    for (const trade of tradesForSymbol) {
      const opp = trade.trade_opportunities;
      if (!opp || !opp.entry_plan_json) continue;

      const entryPrice = Number(opp.entry_plan_json.price || opp.entry_plan_json.entry_price || opp.entry_plan_json.limit_price);
      const orderType = (opp.entry_plan_json.order_type || "").toUpperCase();
      let triggered = false;

      if (orderType.includes("BUY LIMIT")) triggered = currentPrice <= entryPrice;
      else if (orderType.includes("SELL LIMIT")) triggered = currentPrice >= entryPrice;
      else if (orderType.includes("BUY STOP")) triggered = currentPrice >= entryPrice;
      else if (orderType.includes("SELL STOP")) triggered = currentPrice <= entryPrice;
      else triggered = true;

      const ageHours = (Date.now() - new Date(trade.created_at).getTime()) / (1000 * 60 * 60);
      if (ageHours > 12 && !triggered) {
        await supabase.from("user_trades").update({ status: "EXPIRED" }).eq("id", trade.id).eq("status", "PENDING");
        continue;
      }

      if (triggered) {
        // Atomic claim: only one concurrent sweep may move this row out of PENDING.
        const { data: claimed, error: claimError } = await supabase
          .from("user_trades")
          .update({ status: "PROCESSING" })
          .eq("id", trade.id)
          .eq("status", "PENDING")
          .select("id");
        if (claimError || !claimed || claimed.length === 0) {
          console.log(`[Agent Trade] Pending trade ${trade.id} already claimed by another sweep. Skipping.`);
          continue;
        }

        const side = tryNormalizeSide(trade.side);
        const stopLoss = Number(opp.stop_plan_json?.stop);
        const slCheck = validateStopLoss(side, entryPrice, stopLoss);
        if (!side || !slCheck.valid) {
          const reason = !side ? `Invalid side ${JSON.stringify(trade.side)}` : (slCheck as { reason: string }).reason;
          console.error(`[Agent Trade] Refusing to place pending order ${trade.id} (${trade.symbol}): ${reason}`);
          await supabase.from("user_trades").update({ status: "FAILED", error_message: `Rejected before broker: ${reason}` }).eq("id", trade.id);
          continue;
        }

        const tpRaw = Number(opp.take_profit_json?.tp) || undefined;
        const tp1Raw = Number(opp.take_profit_json?.tp1) || undefined;
        const tp2Raw = Number(opp.take_profit_json?.tp2) || undefined;
        const tp3Raw = Number(opp.take_profit_json?.tp3) || undefined;
        const riskDistance = slCheck.riskDistance;
        const isLong = side === "LONG";
        const actionType = isLong ? "ORDER_TYPE_BUY" : "ORDER_TYPE_SELL";

        let targetTP: number | undefined = tpRaw;
        if (trade.trade_type === "QUICK_EXIT") {
          targetTP = tp1Raw || (isLong ? entryPrice + riskDistance : entryPrice - riskDistance);
        } else if (trade.trade_type === "SWING") {
          targetTP = tp2Raw || tpRaw || (isLong ? entryPrice + riskDistance * 2.0 : entryPrice - riskDistance * 2.0);
        } else if (trade.trade_type === "RUNNER") {
          targetTP = tp3Raw || (isLong ? entryPrice + riskDistance * 3.5 : entryPrice - riskDistance * 3.5);
        }

        // Strict Direction Validation
        if (entryPrice > 0 && riskDistance > 0) {
          const tpInvalid = !targetTP || (isLong ? (targetTP <= entryPrice) : (targetTP >= entryPrice));
          if (tpInvalid) {
            const mult = trade.trade_type === "RUNNER" ? 3.5 : (trade.trade_type === "SWING" ? 2.0 : 1.0);
            targetTP = isLong ? Number((entryPrice + (riskDistance * mult)).toFixed(5)) : Number((entryPrice - (riskDistance * mult)).toFixed(5));
          }
        }

        const getDecimals = (sym: string) => {
          if (["US30", "NAS100", "SPX500", "GER30", "BTCUSD", "XAUUSD", "XAGUSD", "UKOIL"].includes(sym)) return 2;
          if (sym.endsWith("JPY")) return 3;
          return 5;
        };
        const decimals = getDecimals(trade.symbol);
        if (targetTP) targetTP = Number(targetTP.toFixed(decimals));
        const safeSl = Number(stopLoss.toFixed(decimals));

        const tradePayload: any = {
          actionType,
          symbol: trade.symbol,
          volume: trade.volume,
          stopLoss: safeSl,
          stopLossUnits: "ABSOLUTE_PRICE",
          takeProfit: targetTP,
          takeProfitUnits: targetTP ? "ABSOLUTE_PRICE" : undefined,
          // MetaAPI clientId: <= 26 chars, deterministic per user_trade so a resend is recognisable.
          clientId: makeClientOrderId(trade.id),
        };

        if (trade.trade_type === "RUNNER" && trade.user_risk_settings?.sync_trailing_stops) {
          const atrRaw = Number(opp.stop_plan_json?.atr);
          if (atrRaw > 0) {
            let trailingDist = Number((atrRaw * 2.0).toFixed(5));
            if (trailingDist > riskDistance * 2.0) trailingDist = Number((riskDistance * 1.5).toFixed(5));
            tradePayload.trailingStopLoss = { distance: { distance: trailingDist, units: "RELATIVE_PRICE" } };
          }
        }

        if (trade.user_risk_settings?.is_live_execution_enabled) {
          const vpsHeartbeatMs = trade.user_risk_settings?.vps_last_heartbeat ? new Date(trade.user_risk_settings.vps_last_heartbeat).getTime() : 0;
          const isVpsAlive = (Date.now() - vpsHeartbeatMs) < 60000;
          const routeToVps = trade.user_risk_settings?.active_broker === "MT5_VPS" && isVpsAlive;

          if (routeToVps) {
            await supabase.from("user_trades").update({ status: "VPS_PENDING" }).eq("id", trade.id);
            executedCount++;
          } else {
            try {
              const metaToken = Deno.env.get("META_API_TOKEN") || "";
              const metaAccountId = Deno.env.get("META_API_ACCOUNT_ID") || "";
              const metaApiUrl = `${baseUrl}/users/current/accounts/${metaAccountId}/trade`;
              const res = await fetchWithTimeout(metaApiUrl, {
                method: "POST",
                headers: { "auth-token": metaToken, "Content-Type": "application/json" },
                body: JSON.stringify(tradePayload),
              }, METAAPI_ORDER_TIMEOUT_MS);
              if (!res.ok) {
                const errorText = await res.text();
                await supabase.from("user_trades").update({ status: "FAILED", error_message: errorText }).eq("id", trade.id);
              } else {
                const data = await res.json();
                await supabase.from("user_trades").update({ status: "OPEN", meta_api_order_id: data.orderId || "EXECUTED" }).eq("id", trade.id);
                executedCount++;
              }
            } catch (e: any) {
              // Timeout/network error: the broker may or may not have the order; do not auto-retry (no duplicate risk).
              await supabase.from("user_trades").update({ status: "FAILED", error_message: `Broker call error (verify at broker before retrying): ${e.message}` }).eq("id", trade.id);
            }
          }
        } else {
          await supabase.from("user_trades").update({ status: "PAPER_OPEN" }).eq("id", trade.id);
          executedCount++;
        }
      }
    }
  }

  return { status: "success", evaluated: pendingTrades.length, executed: executedCount };
}

async function processRetryQueue(_supabase: any) {
  // meta_api_retry_queue was deprecated and dropped in migration 20260822000001_metaapi_cleanup.sql
  // in favor of zero-latency MT5 VPS execution architecture.
  return { status: "success", message: "Deprecated queue inactive", processed: 0, results: [] };
}



Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*" } });
  }

  // --- SECURITY AUTHORIZATION CHECK ---
  // Internal callers only: service-role bearer, x-cron-secret (pg_cron) or x-webhook-secret
  // (DB triggers / inter-agent calls). End-user JWTs are never accepted here.
  if (!isInternalRequest(req)) {
    return unauthorized();
  }

  // State for restoring a claimed opportunity if execution throws before any user_trades exist.
  let claimedSignalId: string | null = null;
  let claimRestoreStatus = "REJECTED";
  let createdTradeCount = 0;
  let existingLegCount = 0;
  let supabase: any = null;

  try {
    const payload: WebhookPayload = await req.json().catch(() => ({}));
    supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

    // MANUAL_EXECUTION is operator-initiated: only the Next.js server (service-role bearer, after
    // verifying the admin) may request it, and it must say who asked.
    if (payload.action === "MANUAL_EXECUTION") {
      if (!isServiceRoleRequest(req)) {
        return jsonResponse({ ok: false, error: "MANUAL_EXECUTION requires the service-role bearer" }, 403);
      }
      if (typeof payload.requested_by !== "string" || !UUID_RE.test(payload.requested_by)) {
        return jsonResponse({ ok: false, error: "MANUAL_EXECUTION requires requested_by (admin user id)" }, 400);
      }
    }

    const isDefensiveAction =
      payload.action === "MANAGE_POSITIONS" ||
      payload.action === "WEEKEND_DEFENSE" ||
      payload.action === "AUTO_EJECT" ||
      payload.action === "EXECUTE_PENDING" ||
      payload.action === "PROCESS_RETRIES" ||
      (payload.type === "UPDATE" && payload.record?.status === "REJECTED");

    const autoTrading = await isAutoTradingEnabled(supabase);
    if (!autoTrading && !isDefensiveAction) {
      console.log("[Agent Guard] Skipped: Auto-trading is disabled.");
      return new Response(JSON.stringify({ ok: true, message: "Auto-trading is paused" }), { headers: { "content-type": "application/json" } });
    }

    // --- AUTO-EJECT LOGIC (Signal Invalidation Webhook) ---
    const isAutoEjectWebhook = payload.type === "UPDATE" && payload.table === "trade_opportunities" && payload.record?.status === "REJECTED";
    if (payload.action === "AUTO_EJECT" || isAutoEjectWebhook) {
      // Never trust the request body for the signal state: re-read it from the DB.
      const ejectId = payload.record?.id || payload.opportunity_id;
      if (!ejectId) return new Response("No valid signal id provided for auto-eject", { status: 400 });
      const { data: signal } = await supabase.from("trade_opportunities").select("*").eq("id", ejectId).maybeSingle();
      const oldSignal = payload.old_record;

      if (!signal || !signal.id) return new Response("Signal not found for auto-eject", { status: 404 });
      if (oldSignal && oldSignal.status === "REJECTED") {
        return new Response("Signal is not newly rejected. Ignoring.", { status: 200 });
      }
      const allowedEjectStatuses = isAutoEjectWebhook ? ["REJECTED"] : EJECTABLE_SIGNAL_STATUSES;
      if (!allowedEjectStatuses.includes(signal.status)) {
        console.warn(`[Auto-Eject] Refusing to eject ${signal.symbol} (${signal.id}): DB status is ${signal.status}.`);
        return new Response(`Signal status ${signal.status} is not ejectable. Ignoring.`, { status: 200 });
      }

      const { data: openTrades, error: tradesError } = await supabase
        .from("user_trades")
        .select("*")
        .eq("opportunity_id", signal.id)
        .in("status", ["PENDING", "ACTIVE", "OPEN", "PAPER_OPEN", "VPS_PENDING", "VPS_PROCESSING"]);

      if (tradesError || !openTrades || openTrades.length === 0) {
        return new Response("No active trades found for this signal. Nothing to eject.", { status: 200 });
      }

      console.log(`🚨 [Auto-Eject] AI downgraded signal ${signal.symbol}. ${openTrades.length} open trades found.`);

      const { data: vpsSettings } = await supabase.from("user_risk_settings").select("vps_last_heartbeat").eq("is_master_account", true).single();
      const lastHeartbeat = vpsSettings?.vps_last_heartbeat ? new Date(vpsSettings.vps_last_heartbeat).getTime() : 0;
      const isVpsAlive = (Date.now() - lastHeartbeat) < 60000;

      let closedCount = 0;
      let errorCount = 0;

      for (const trade of openTrades) {
        if (!trade.meta_api_order_id) continue;
        try {
          if (isVpsAlive) {
            await supabase.from("user_trades").update({ status: "VPS_CLOSE", error_message: "AI Auto-Eject Triggered" }).eq("meta_api_order_id", trade.meta_api_order_id);
            closedCount++;
          } else if (META_API_TOKEN && META_API_ACCOUNT_ID) {
            const closeReq = { actionType: "POSITION_CLOSE_ID", positionId: trade.meta_api_order_id };
            const closeRes = await metaApiTrade(closeReq);
            if (closeRes.ok) {
              await supabase.from("user_trades").update({ status: "CLOSED", error_message: "AI Auto-Eject (MetaAPI)" }).eq("meta_api_order_id", trade.meta_api_order_id);
              closedCount++;
            } else {
              await auditBrokerFailure(supabase, `Auto-Eject close ${trade.meta_api_order_id}`, closeReq, closeRes);
              errorCount++;
            }
          }
        } catch (e) {
          errorCount++;
        }
      }

      let cleanRiskReason = (signal.ai_risks || "AI invalidated the setup due to adverse risk/confluence shifts.").trim();
      if (cleanRiskReason.length > 200) {
        cleanRiskReason = cleanRiskReason.slice(0, 197) + "...";
      }

      const isProfitSecured = signal.status === "WON" || cleanRiskReason.toLowerCase().includes("profit secured");
      let tgMessage: string;
      if (closedCount > 0) {
        tgMessage = [
          isProfitSecured ? `🎯 <b>PROFIT ENGINE | TAKE PROFIT SECURED (${signal.symbol})</b>` : `🛡️ <b>RISK ENGINE | EMERGENCY AUTO-EJECT (${signal.symbol})</b>`,
          `━━━━━━━━━━━━━━━━━━━━━`,
          isProfitSecured ? `✅ <b>Trigger:</b> Early Take-Profit Secured` : `⚠️ <b>Trigger:</b> Active Signal Invalidation`,
          `<i>${cleanRiskReason}</i>`,
          ``,
          `⚡ <b>Action Taken:</b>`,
          `• Closed <b>${closedCount} active position${closedCount > 1 ? "s" : ""}</b> via ${isVpsAlive ? "MT5 VPS" : "MetaAPI"} with profit locked in`,
          errorCount > 0 ? `• ⚠️ ${errorCount} error(s) occurred during closure` : `• ✅ All positions closed successfully`
        ].join("\n");
      } else {
        tgMessage = [
          `🛡️ <b>RISK ENGINE | SIGNAL CANCELLED (${signal.symbol})</b>`,
          `━━━━━━━━━━━━━━━━━━━━━`,
          `ℹ️ <b>Status:</b> Setup Invalidation / Execution Skipped`,
          `<i>${cleanRiskReason}</i>`,
          ``,
          `⚡ <b>Action Taken:</b>`,
          `• Signal aborted before broker execution (0 live trades affected)`,
          `• Capital Protected: <b>$0.00 exposure at risk</b>`
        ].join("\n");
      }

      await notifyTelegram(tgMessage);
      await insertAuditLog(supabase, {
        actor_type: "SYSTEM",
        action: "AUTO_EJECT_EXECUTED",
        entity_type: "research",
        entity_id: signal.id,
        payload_json: {
          reason: cleanRiskReason,
          closedCount,
          errorCount,
          route: isVpsAlive ? "VPS" : "MetaAPI"
        }
      });

      return new Response(`Auto-eject executed via ${isVpsAlive ? "VPS" : "MetaAPI"}. ${closedCount} trades closed.`, { status: 200 });
    }

    // --- WEEKEND / END-OF-SESSION ROLL-OVER DEFENSE ---
    if (payload.action === "WEEKEND_DEFENSE") {
      console.log("🛡️ [Weekend Defense] Executing Roll-over sweep...");

      const { data: vpsSettings } = await supabase.from("user_risk_settings").select("vps_last_heartbeat").eq("is_master_account", true).single();
      const lastHeartbeat = vpsSettings?.vps_last_heartbeat ? new Date(vpsSettings.vps_last_heartbeat).getTime() : 0;
      const isVpsAlive = (Date.now() - lastHeartbeat) < 60000;

      const DRY_RUN = Deno.env.get("WEEKEND_DEFENSE_DRY_RUN") === "true";

      const { data: openTrades, error } = await supabase
        .from("user_trades")
        .select("id, meta_api_order_id, symbol, side, status, user_id, open_price, opportunity_id")
        .in("status", ["OPEN", "VPS_PENDING", "ACTIVE"])
        .not("meta_api_order_id", "is", null);

      if (error || !openTrades || openTrades.length === 0) {
        await notifyTelegram("🛡️ <b>Weekend Defense:</b> No open trades to protect. All clear!");
        return new Response("No open trades to defend.", { status: 200 });
      }

      // Exempt Crypto from weekend defense because Crypto trades 24/7
      const vulnerableTrades = openTrades.filter((t: any) => t.symbol ? !isCrypto(t.symbol) : true);
      const uniqueOrders = [...new Set(vulnerableTrades.map((t: any) => t.meta_api_order_id))];

      if (uniqueOrders.length === 0) {
        console.log("[Weekend Defense] Open trades exist but all are 24/7 crypto. No weekend liquidation needed.");
        await notifyTelegram("🛡️ <b>Weekend Defense:</b> Only 24/7 crypto trades open. No weekend rollover risk to protect.");
        return new Response("No non-crypto trades to defend.", { status: 200 });
      }

      console.log(`[Weekend Defense] Found ${uniqueOrders.length} unique master orders to evaluate. Routing via ${isVpsAlive ? "VPS" : "MetaAPI"}.`);

      // Fetch market data PTI snapshot as fallback pricing
      const { data: ptiData } = await supabase.from("market_data_pti").select("symbol, data_json");
      const ptiMap = new Map<string, any>();
      if (ptiData) {
        for (const p of ptiData) {
          ptiMap.set(p.symbol, p.data_json);
        }
      }

      let closedCount = 0, movedToBeCount = 0, errorCount = 0;
      const closedSymbols: string[] = [];
      const beSymbols: string[] = [];

      for (const orderId of uniqueOrders) {
        try {
          const tradeData = openTrades.find((t: any) => t.meta_api_order_id === orderId);
          if (!tradeData) continue;

          let position = null;
          if (META_API_TOKEN && META_API_ACCOUNT_ID) {
            try {
              const posRes = await fetchWithTimeout(`${META_API_BASE_URL}/users/current/accounts/${META_API_ACCOUNT_ID}/positions/${orderId}`, { headers: { "auth-token": META_API_TOKEN } }, METAAPI_TIMEOUT_MS);
              if (!posRes.ok) {
                if (posRes.status === 404) {
                  // Position already closed on broker
                  await supabase.from("user_trades").update({ status: "CLOSED" }).eq("meta_api_order_id", orderId).eq("status", "OPEN");
                  continue;
                }
              } else {
                position = await posRes.json();
                if (position?.error) {
                  console.warn(`[Weekend Defense] Position error for ${orderId}:`, position.error);
                  position = null;
                }
              }
            } catch (e) {
              console.warn(`[Weekend Defense] MetaAPI position fetch failed for ${orderId}:`, e);
            }
          }

          const symbol = tradeData.symbol;
          const openPrice = position ? Number(position.openPrice) : (Number(tradeData.open_price) || 0);
          const tradeSide = tryNormalizeSide(tradeData.side);
          if (!tradeSide) {
            console.error(`[Weekend Defense] Skipping ${orderId}: invalid side ${JSON.stringify(tradeData.side)}.`);
            errorCount++;
            continue;
          }
          const isLong = tradeSide === "LONG";
          const ptiSnap = ptiMap.get(symbol);
          const currentPrice = position ? Number(position.currentPrice) : (ptiSnap?.c || openPrice);

          const profit = position
            ? (Number(position.profit) || 0)
            : (openPrice > 0 ? (isLong ? currentPrice - openPrice : openPrice - currentPrice) : 0);

          if (profit <= 0) {
            console.log(`[Weekend Defense] ${symbol} (${orderId}) LOSER (profit $${profit.toFixed(2)}). CLOSING via ${isVpsAlive ? "VPS" : "MetaAPI"}.`);
            if (!DRY_RUN) {
              if (isVpsAlive) {
                await supabase.from("user_trades").update({ status: "VPS_CLOSE", error_message: "Weekend Defense Liquidation" }).eq("meta_api_order_id", orderId);
                closedSymbols.push(`${symbol} (via VPS)`);
                closedCount++;
              } else if (META_API_TOKEN && META_API_ACCOUNT_ID) {
                const closeReq = { actionType: "POSITION_CLOSE_ID", positionId: orderId };
                const closeRes = await metaApiTrade(closeReq);
                if (!closeRes.ok) await auditBrokerFailure(supabase, `Weekend Defense close ${orderId}`, closeReq, closeRes);
                if (closeRes.ok) {
                  await supabase.from("user_trades").update({ status: "CLOSED", error_message: "Weekend Defense (MetaAPI)" }).eq("meta_api_order_id", orderId);
                  closedSymbols.push(`${symbol} ($${profit.toFixed(2)})`);
                  closedCount++;
                } else {
                  errorCount++;
                }
              }
            } else {
              closedSymbols.push(`${symbol} [DRY]`);
              closedCount++;
            }
          } else {
            console.log(`[Weekend Defense] ${symbol} (${orderId}) WINNER (profit $${profit.toFixed(2)}). Moving SL to BE (${openPrice}).`);
            if (!DRY_RUN) {
              let modified = false;
              if (isVpsAlive && tradeData.opportunity_id) {
                const { data: currentOpp } = await supabase.from("trade_opportunities").select("stop_plan_json").eq("id", tradeData.opportunity_id).single();
                if (currentOpp) {
                  const updatedJson = { ...currentOpp.stop_plan_json, stop: openPrice };
                  const modRes = await supabase.from("trade_opportunities").update({ stop_plan_json: updatedJson }).eq("id", tradeData.opportunity_id);
                  if (!modRes.error) {
                    beSymbols.push(`${symbol} (+$${profit.toFixed(2)} via VPS)`);
                    movedToBeCount++;
                    modified = true;
                  }
                }
              }
              if (META_API_TOKEN && META_API_ACCOUNT_ID) {
                const modRes = await metaApiTrade({ actionType: "POSITION_MODIFY", positionId: orderId, stopLoss: openPrice, takeProfit: position?.takeProfit });
                if (modRes.ok) {
                  if (!modified) {
                    beSymbols.push(`${symbol} (+$${profit.toFixed(2)})`);
                    movedToBeCount++;
                    modified = true;
                  }
                } else if (!modified) {
                  errorCount++;
                }
              }
            } else {
              beSymbols.push(`${symbol} (+$${profit.toFixed(2)}) [DRY]`);
              movedToBeCount++;
            }
          }

          await new Promise(resolve => setTimeout(resolve, 300));
        } catch (err: any) {
          console.error(`[Weekend Defense] Error processing ${orderId}:`, err);
          errorCount++;
        }
      }

      const report = { status: DRY_RUN ? "DRY_RUN_COMPLETE" : "EXECUTION_COMPLETE", evaluated: uniqueOrders.length, closed_at_market: closedCount, sl_moved_to_be: movedToBeCount, errors: errorCount };
      const tgLines = [
        `🛡️ <b>Weekend Defense Complete${DRY_RUN ? " (DRY RUN)" : ""}</b>`,
        ``,
        `📊 <b>Summary (${uniqueOrders.length} positions evaluated):</b>`,
        closedCount > 0 ? `❌ Closed ${closedCount} losers: ${closedSymbols.join(", ")}` : `✅ No losing positions`,
        movedToBeCount > 0 ? `🔒 SL → Break-Even on ${movedToBeCount}: ${beSymbols.join(", ")}` : `ℹ️ No profitable positions to protect`,
        errorCount > 0 ? `⚠️ ${errorCount} errors — check logs` : "",
        ``,
        `<i>Capital is protected for the weekend.</i>`
      ].filter(Boolean).join("\n");
      await notifyTelegram(tgLines);
      await insertAuditLog(supabase, { actor_type: "SYSTEM", action: "WEEKEND_DEFENSE_EXECUTED", entity_type: "system", entity_id: "global", payload_json: report });

      return new Response(JSON.stringify(report), { status: 200, headers: { "Content-Type": "application/json" } });
    }

    // --- PENDING ORDER PRICE TRIGGER MONITORING ---
    if (payload.action === "EXECUTE_PENDING") {
      // Triggering a pending order opens a new position: honour the kill switch.
      if (!autoTrading) {
        console.log("[Agent Guard] Skipped pending-order execution: auto-trading is disabled.");
        return jsonResponse({ ok: true, message: "Auto-trading is paused; pending orders not executed" });
      }
      console.log("[Agent Trade] Evaluating pending limit/stop orders...");
      const result = await executePendingOrders(supabase);
      return new Response(JSON.stringify(result), { status: 200, headers: { "Content-Type": "application/json" } });
    }

    // --- BROKER RETRY QUEUE WORKER ---
    if (payload.action === "PROCESS_RETRIES") {
      console.log("[Agent Trade] Processing MetaAPI retry queue...");
      const result = await processRetryQueue(supabase);
      return new Response(JSON.stringify(result), { status: 200, headers: { "Content-Type": "application/json" } });
    }

    // --- RUNNER HANDOFF LOGIC ---
    if ((payload as any).action === "RUNNER_HANDOFF") {
       const tradeId = (payload as any).trade_id;
       if (!tradeId) return new Response("Missing trade_id for runner handoff", { status: 400 });

       const { data: trade } = await supabase.from("user_trades").select("*, trade_opportunities(*)").eq("id", tradeId).single();
       if (!trade) return new Response("Trade not found", { status: 404 });

       console.log(`[Runner Handoff] Intercepted +2.0R Scalp for ${trade.symbol}. Escalating to Swing Agent & Modifying Order to Break-Even.`);
       
       const opp = trade.trade_opportunities;
       const entryPrice = opp?.entry_plan_json?.price || opp?.entry_plan_json?.entry_price || opp?.entry_plan_json?.limit_price;
       
       if (entryPrice && trade.meta_api_order_id) {
           // We notify the Master Broker via MetaAPI to modify the stop loss to break even
           const metaApiUrl = `${META_API_BASE_URL}/users/current/accounts/${META_API_ACCOUNT_ID}/trade`;
           
           try {
             const modRes = await fetchWithTimeout(metaApiUrl, {
               method: "PUT",
               headers: {
                 "auth-token": META_API_TOKEN || "",
                 "Content-Type": "application/json",
                 "Accept": "application/json"
               },
               body: JSON.stringify({
                 actionType: "POSITION_MODIFY",
                 positionId: trade.meta_api_order_id,
                 stopLoss: entryPrice
               })
             }, METAAPI_TIMEOUT_MS);
             if (modRes.ok) {
               console.log(`[Runner Handoff] Successfully modified MetaAPI position ${trade.meta_api_order_id} Stop Loss to Break-Even (${entryPrice})`);
             } else {
               console.error(`[Runner Handoff] MetaAPI Position Modify returned HTTP ${modRes.status}: ${await modRes.text().catch(() => "")}`);
             }
           } catch (err) {
             console.error("[Runner Handoff] MetaAPI Position Modify Failed:", err);
           }
       }

       // Transfer ownership to agent-swing for extended TP management
       await supabase.from("trade_opportunities").update({ source: "agent-swing", ai_summary: opp.ai_summary + "\n\n[Runner Handoff] Upgraded to Swing Trade. Stop loss moved to Break-Even." }).eq("id", trade.opportunity_id);
       
       return new Response("Runner handoff complete.", { status: 200 });
    }

    // --- ORDER MODIFICATION LOGIC (agent-risk) ---
    if ((payload as any).action === "MODIFY_ORDER") {
       const oppId = (payload as any).opportunity_id;
       const modType = (payload as any).modification_type; // "TIGHTEN_STOP" or "REDUCE_RISK"
       const newSl = (payload as any).new_sl;

       if (!oppId) return new Response("Missing opportunity_id", { status: 400 });

       const { data: opp } = await supabase.from("trade_opportunities").select("*").eq("id", oppId).single();
       if (!opp) return new Response("Opportunity not found", { status: 404 });

       if (modType === "TIGHTEN_STOP" && newSl !== undefined && newSl !== null) {
           const newSlNum = Number(newSl);
           const oppSide = tryNormalizeSide(opp.side);
           const currentStop = Number(opp.stop_plan_json?.stop);
           if (!Number.isFinite(newSlNum) || newSlNum <= 0 || !oppSide) {
             return new Response("Invalid new_sl or signal side for TIGHTEN_STOP", { status: 400 });
           }
           // A "tighten" may never loosen the existing stop.
           if (Number.isFinite(currentStop) && currentStop > 0) {
             const loosens = oppSide === "LONG" ? newSlNum < currentStop : newSlNum > currentStop;
             if (loosens) {
               console.warn(`[Order Modify] Ignoring TIGHTEN_STOP for ${opp.symbol}: ${newSlNum} would loosen current stop ${currentStop}.`);
               return new Response("TIGHTEN_STOP ignored: new stop is looser than current stop", { status: 200 });
             }
           }
           const updatedJson = { ...opp.stop_plan_json, stop: newSlNum };
           await supabase.from("trade_opportunities").update({ 
               stop_plan_json: updatedJson,
               ai_risks: opp.ai_risks + `\n[agent-risk] Stop Loss dynamically tightened to ${newSlNum}`
           }).eq("id", oppId);
           console.log(`[Order Modify] Tightened stop loss for ${opp.symbol} to ${newSlNum}`);
       } else if (modType === "REDUCE_RISK") {
           // For VPS EA, we signal a partial close by setting a flag or we can execute via MetaAPI if active
           // For now, we update the DB to instruct the VPS to halve the position
           await supabase.from("trade_opportunities").update({
               ai_risks: opp.ai_risks + `\n[agent-risk] REDUCE_RISK command issued. Flagged for 50% partial close.`
           }).eq("id", oppId);
           console.log(`[Order Modify] REDUCE_RISK issued for ${opp.symbol}`);
       }

       return new Response("Order modification processed", { status: 200 });
    }

    // --- POSITION MANAGER LOGIC ---
    if ((payload as any).action === "MANAGE_POSITIONS") {
      console.log("[Position Manager] Starting sweep...");

      // Autonomously evaluate pending limit orders and process broker retry queue
      if (autoTrading) {
        await executePendingOrders(supabase).catch((err) => console.error("[Position Manager] Pending orders error:", err));
      } else {
        console.log("[Position Manager] Auto-trading disabled: not triggering pending entries (defensive management continues).");
      }
      await processRetryQueue(supabase).catch((err) => console.error("[Position Manager] Retry queue error:", err));

      if (!META_API_TOKEN || !META_API_ACCOUNT_ID) {
        return new Response("Missing MetaAPI credentials", { status: 500 });
      }

      const { data: openTradesData, error } = await supabase
        .from("user_trades")
        .select(`
          id, meta_api_order_id, symbol, side, status, trade_type, user_id, open_price, created_at, opportunity_id,
          trade_opportunities (
            id, timeframe, entry_plan_json, stop_plan_json, take_profit_json
          )
        `)
        .in("status", ["OPEN", "VPS_CLOSE", "VPS_PENDING"])
        .not("meta_api_order_id", "is", null);

      const openTrades = openTradesData || [];

      const orderMap = new Map<string, any>();
      const knownMap = new Map<string, any>();
      for (const t of openTrades) {
         const id = t.meta_api_order_id;
         if (!id) continue;
         
         const existingKnown = knownMap.get(id);
         if (!existingKnown || t.trade_type === "RUNNER") {
             knownMap.set(id, t);
         }
         
         if (t.status === "OPEN") {
             const existingOrder = orderMap.get(id);
             if (!existingOrder || t.trade_type === "RUNNER") {
                 orderMap.set(id, t);
             }
         }
      }

      // --- VPS HEARTBEAT CHECK ---
      const { data: vpsSettings } = await supabase.from("user_risk_settings").select("vps_last_heartbeat").eq("is_master_account", true).maybeSingle();
      let isVpsAlive = false;
      if (vpsSettings?.vps_last_heartbeat) {
         const heartbeatTime = new Date(vpsSettings.vps_last_heartbeat).getTime();
         isVpsAlive = (Date.now() - heartbeatTime) < 60000;
      }
      if (!isVpsAlive) {
         console.warn("[Position Manager] WARNING: VPS Heartbeat is DEAD. Failing over to MetaAPI for all modifications.");
      }

      // --- REVERSE SYNC: ORPHAN RECOVERY & PENDING ORDERS ---
      const pendingOrdersMap = new Map<string, any>();
      try {
        const allPosRes = await fetchWithTimeout(
          `${META_API_BASE_URL}/users/current/accounts/${META_API_ACCOUNT_ID}/positions`,
          { headers: { "auth-token": META_API_TOKEN } },
          METAAPI_TIMEOUT_MS
        );
        if (allPosRes.ok) {
          const allPositions = await allPosRes.json();
          for (const pos of allPositions) {
             const posId = pos.id;
              if (!knownMap.has(posId)) {
                 console.log(`[Position Manager] Reverse-Sync: Found orphaned broker trade ${posId} (${pos.symbol}). Recovering...`);
                 // Recover the trade in the database
                 await supabase.from("user_trades").update({ status: "OPEN", open_price: pos.openPrice || null }).eq("meta_api_order_id", posId);
                 
                 // Fetch the recovered trade to manage it in this cycle
                 const { data: recoveredTrade } = await supabase
                   .from("user_trades")
                   .select(`id, meta_api_order_id, symbol, side, status, trade_type, user_id, open_price, created_at, opportunity_id, trade_opportunities(id, timeframe, entry_plan_json, stop_plan_json, take_profit_json)`)
                   .eq("meta_api_order_id", posId)
                   .maybeSingle();
                   
                 if (recoveredTrade) {
                    orderMap.set(posId, recoveredTrade);
                 }
              } else if (pos.openPrice && knownMap.get(posId)?.open_price === null) {
                 await supabase.from("user_trades").update({ open_price: pos.openPrice }).eq("meta_api_order_id", posId);
              }
          }
        }

        const allOrdRes = await fetchWithTimeout(
          `${META_API_BASE_URL}/users/current/accounts/${META_API_ACCOUNT_ID}/orders`,
          { headers: { "auth-token": META_API_TOKEN } },
          METAAPI_TIMEOUT_MS
        );
        if (allOrdRes.ok) {
           const allOrders = await allOrdRes.json();
           for (const ord of allOrders) {
              pendingOrdersMap.set(ord.id, ord);

              // Auto-clean any broker pending order not recognized in active DB trades AND > 8h old
              if (!knownMap.has(ord.id)) {
                 const orderTime = ord.time ? new Date(ord.time).getTime() : 0;
                 const ageHours = (Date.now() - orderTime) / (1000 * 60 * 60);
                 if (ageHours >= 8) {
                    console.log(`[Position Manager] Garbage Collection: Cancelling orphaned broker pending order ${ord.id} (${ord.symbol}, ${ageHours.toFixed(1)}h old)...`);
                    const cancelReq = { actionType: "ORDER_CANCEL", orderId: ord.id };
                    const cancelRes = await metaApiTrade(cancelReq);
                    if (!cancelRes.ok) {
                      await auditBrokerFailure(supabase, `Orphan GC cancel ${ord.id}`, cancelReq, cancelRes);
                      continue;
                    }
                    const { data: cancelledTrades } = await supabase
                       .from("user_trades")
                       .update({ status: "CLOSED", error_message: "Order cancelled (orphaned stale limit order > 8h)", closed_at: new Date().toISOString() })
                       .eq("meta_api_order_id", ord.id)
                       .select("opportunity_id");

                     if (cancelledTrades && cancelledTrades.length > 0) {
                       for (const ct of cancelledTrades) {
                         if (ct.opportunity_id) {
                           const { data: remainingLegs } = await supabase
                             .from("user_trades")
                             .select("id")
                             .eq("opportunity_id", ct.opportunity_id)
                             .in("status", ["OPEN", "PENDING", "VPS_PENDING", "VPS_PROCESSING"]);

                           if (!remainingLegs || remainingLegs.length === 0) {
                             await supabase
                               .from("trade_opportunities")
                               .update({ status: "EXPIRED", r_multiple: 0, closed_at: new Date().toISOString() })
                               .eq("id", ct.opportunity_id)
                               .in("status", ["ACTIVE", "APPROVED"]);
                           }
                         }
                       }
                     }
                 }
              }
           }
        }
      } catch (e) {
        console.error("[Position Manager] Reverse/Orders-Sync failed:", e);
      }

      // --- NEWS DEFENSE SHIELD (Pre-Event Alerts, Volatility Lockout & Auto-Defense) ---
      await evaluateNewsDefenseShield(supabase, openTrades, pendingOrdersMap, isVpsAlive).catch((err) => {
        console.error("[Position Manager] News defense shield error:", err);
      });

      if (orderMap.size === 0 && pendingOrdersMap.size === 0) {
        return new Response(JSON.stringify({ message: "No open trades or pending orders to manage" }), { status: 200 });
      }

      const moves: { symbol: string; action: string; from: number; to: number }[] = [];
      const errors: string[] = [];
      const atrCache = new Map<string, number>();
      const uniqueSymbols = [...new Set([...orderMap.values()].map(t => t.symbol))];

      // --- AUTONOMOUS DE-LEVERAGING CHECK ---
      const { data: treasurySetting } = await supabase.from("system_settings").select("value").eq("key", "treasury_status").single();
      const isSolvent = treasurySetting?.value?.is_solvent !== false;
      if (!isSolvent) console.log("🚨 [Position Manager] TREASURY INSOLVENT. Autonomous De-Leveraging is ACTIVE.");

      // --- EOD SCALP CHECK ---
      const nyHour = new Date(new Date().toLocaleString("en-US", { timeZone: "America/New_York" })).getHours();
      const isEodScalp = nyHour >= 16;
      if (isEodScalp) console.log("[Position Manager] NY Time is >= 16:00 (4 PM). EOD Scalp Liquidation is ACTIVE.");

      for (const symbol of uniqueSymbols) {
        try {
          const bars = await fetchRecentBars(supabase, symbol, 50);
          if (bars.length >= 14) {
            const atr = computeAtr14(
              bars.map((b: any) => b.h),
              bars.map((b: any) => b.l),
              bars.map((b: any) => b.c)
            );
            atrCache.set(symbol, atr || 0);
          }
        } catch (_) { /* non-fatal */ }
      }

      // --- AI-DRIVEN INVALIDATION QUERY ---
      const fourHoursAgo = new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString();
      const { data: latestOpps, error: latestOppsError } = await supabase
        .from("trade_opportunities")
        .select("id, symbol, side, ai_summary, status, source, timeframe")
        .in("symbol", uniqueSymbols)
        .in("status", ["APPROVED", "ACTIVE"])
        .gte("created_at", fourHoursAgo)
        .order("created_at", { ascending: false });
        
      if (latestOppsError) console.error("[Position Manager] Error fetching latest opps:", latestOppsError);

      const latestOppMap = new Map<string, any>();
      if (latestOpps) {
         for (const opp of latestOpps) {
            if (!latestOppMap.has(opp.symbol)) {
               latestOppMap.set(opp.symbol, opp); // Only keeps the most recent approved/active one
            }
         }
      }
      // --- END QUERY ---
      // --- FETCH MARKET DATA (FOR VPS EXCLUSION) ---
      const ptiMap = new Map<string, any>();
      await Promise.all(uniqueSymbols.map(async (sym) => {
         const { data: ptiData } = await supabase
           .from("market_data_pti")
           .select("symbol, c")
           .eq("symbol", sym)
           .order("ts", { ascending: false })
           .limit(1)
           .single();
         if (ptiData) {
            ptiMap.set(sym, ptiData);
         }
      }));
      
for (const [orderId, trade] of orderMap) {
        try {
          const tradeSide = tryNormalizeSide(trade.side);
          if (!tradeSide) {
            errors.push(`${orderId}: invalid side ${JSON.stringify(trade.side)}`);
            continue;
          }
          // --- 1. BROKER SYNC CHECK & GARBAGE COLLECTION ---
          let position = null;
          let isPendingOrder = pendingOrdersMap.has(orderId);
          let orderData = pendingOrdersMap.get(orderId);

          if (isPendingOrder) {
             let isGCd = false;
             // --- PENDING ORDER GARBAGE COLLECTION ---
             try {
                 let isMissedFill = false;
                 
                  // 1. Timeframe-Aware Dynamic TTL:
                  // 30m / Intraday: 3 hours (6 bars)
                  // 1D / 4H / Swing: 12 hours
                  const opp = trade.trade_opportunities;
                  const tf = opp?.timeframe?.toLowerCase() || "30m";
                  const maxTtlHours = (tf === "1d" || tf === "4h" || opp?.source === "agent-swing") ? 12 : 3;

                  let ageHours = 0;
                  if (orderData.time) {
                    const orderTime = new Date(orderData.time).getTime();
                    ageHours = (Date.now() - orderTime) / (1000 * 60 * 60);
                  } else if (trade.created_at) {
                    const tradeTime = new Date(trade.created_at).getTime();
                    ageHours = (Date.now() - tradeTime) / (1000 * 60 * 60);
                  }

                  // 2. Price-Action / Runaway Based GC: Did the market hit the primary target without filling?
                  // STRICT GUARDS:
                  // a. Pending order must be active for at least 1.0 hour (never prematurely kill resting limits in first 60m)
                  // b. Check against primary target (TP2 / TP), NOT intermediate TP1
                  // c. Ensure target is structurally aligned with trade direction
                  const currentPrice = orderData.currentPrice || ptiMap.get(trade.symbol)?.c;
                  const targetPrice = opp?.take_profit_json?.tp2 || opp?.take_profit_json?.tp;
                  const entryPrice = opp?.entry_plan_json?.price || opp?.entry_plan_json?.suggested_entry_price;
                  const isLong = tradeSide === "LONG";

                  if (ageHours >= 1.0 && currentPrice && targetPrice && entryPrice) {
                    if (isLong && targetPrice > entryPrice && currentPrice >= targetPrice) {
                      isMissedFill = true;
                    } else if (!isLong && targetPrice < entryPrice && currentPrice <= targetPrice) {
                      isMissedFill = true;
                    }
                  }
                   
                 if (ageHours >= maxTtlHours || isMissedFill) {
                   const reasonStr = isMissedFill 
                      ? "Missed Fill: Market took off towards target without triggering entry"
                      : `Stale pending order > ${maxTtlHours}h (${tf})`;
                   console.log(`[Position Manager] Garbage Collection: Cancelling pending order ${orderId} for ${trade.symbol}. Reason: ${reasonStr}`);
                   const gcReq = { actionType: "ORDER_CANCEL", orderId };
                   const gcRes = await metaApiTrade(gcReq);
                   if (!gcRes.ok) {
                     await auditBrokerFailure(supabase, `Pending GC cancel ${orderId}`, gcReq, gcRes);
                     errors.push(`${trade.symbol} ${orderId}: GC cancel failed (MetaAPI ${gcRes.status})`);
                     continue;
                   }
                   await supabase.from("user_trades").update({ status: "CLOSED", error_message: `Order cancelled (${reasonStr})` }).eq("meta_api_order_id", orderId);
                   if (trade.opportunity_id) {
                     await supabase.from("trade_opportunities").update({ status: "EXPIRED", closed_at: new Date().toISOString() }).eq("id", trade.opportunity_id).in("status", ["ACTIVE", "APPROVED"]);
                   }
                   isGCd = true;
                 }
             } catch (e) {
                 console.error(`[Position Manager] Failed to process pending order for GC:`, e);
             }
             if (isGCd) continue;
          } else {
             // NOT a pending order. Check position.
             
             // If open_price is null and the order is older than timeframe TTL, it is a stale unfilled order that was missed or cancelled
             const opp = trade.trade_opportunities;
             const tf = opp?.timeframe?.toLowerCase() || "30m";
             const maxTtlHours = (tf === "1d" || tf === "4h" || opp?.source === "agent-swing") ? 12 : 3;

             const tradeAgeHours = trade.created_at ? (Date.now() - new Date(trade.created_at).getTime()) / (1000 * 60 * 60) : 0;
             if (trade.open_price === null && trade.status !== "OPEN" && tradeAgeHours >= maxTtlHours) {
               console.log(`[Position Manager] Garbage Collection: Stale unfilled trade ${trade.id} (${trade.symbol}, ${tradeAgeHours.toFixed(1)}h old, open_price=null). Marking CLOSED.`);
               await supabase.from("user_trades").update({ status: "CLOSED", error_message: `Order cancelled (Stale unfilled pending order > ${maxTtlHours}h)` }).eq("id", trade.id);
               if (trade.opportunity_id) {
                 await supabase.from("trade_opportunities").update({ status: "EXPIRED", closed_at: new Date().toISOString() }).eq("id", trade.opportunity_id).in("status", ["ACTIVE", "APPROVED"]);
               }
               continue;
             }
             
             if (isVpsAlive) {
                 // For VPS EXCLUSION, we bypass MetaAPI polling as the VPS EA locally manages position existence.
                 // We mock the position object with live PTI data so that AI invalidation and trailing stop math can execute.
                 const snap = ptiMap.get(trade.symbol);
                 const currentPrice = snap?.c || (trade.trade_opportunities?.entry_plan_json?.price || 0);
                 const entryPrice = trade.open_price || trade.trade_opportunities?.entry_plan_json?.price || currentPrice;
                 const isLong = tradeSide === "LONG";
                 const syntheticProfit = isLong ? (currentPrice - entryPrice) : (entryPrice - currentPrice);

                 position = { 
                    unrealizedProfit: syntheticProfit, 
                    profit: syntheticProfit, 
                    currentPrice,
                    stopLoss: trade.trade_opportunities?.stop_plan_json?.stop || trade.trade_opportunities?.stop_plan_json?.initial || 0,
                    takeProfit: trade.trade_opportunities?.take_profit_json?.tp || 0,
                    volume: trade.volume || 0.01 
                 };
             } else {
                 const posRes = await fetchWithTimeout(
                   `${META_API_BASE_URL}/users/current/accounts/${META_API_ACCOUNT_ID}/positions/${orderId}`,
                   { headers: { "auth-token": META_API_TOKEN } },
                   METAAPI_TIMEOUT_MS
                 );

                 if (!posRes.ok) {
                    if (posRes.status === 404) {
                       // Not a position, not an order (we checked pendingOrdersMap) -> It is TRULY CLOSED
                       await supabase.from("user_trades").update({ status: "CLOSED" }).eq("meta_api_order_id", orderId).eq("status", "OPEN");
                       continue;
                    } else {
                       // Broker returned a 500 error or timeout, DO NOT close the trade!
                       console.warn(`[Position Manager] Broker sync failed for ${orderId}. posRes: ${posRes.status}. Retrying later.`);
                       continue;
                    }
                 } else {
                    position = await posRes.json();
                 }
             }
          }

          if (position?.error) continue;

          const opp = trade.trade_opportunities;
          if (!opp) continue;

          // --- AI-DRIVEN INVALIDATION CHECK ---
          const latestSignal = latestOppMap.get(trade.symbol);
          if (latestSignal) {
             const isOpposite = tryNormalizeSide(latestSignal.side) !== tradeSide;
             const isHighConviction = latestSignal.ai_summary?.includes("S-Tier") || latestSignal.ai_summary?.includes("A-Tier");
             
             // Swing Protection: Ignore lower-timeframe noise if this is part of the Swing trade family (SWING or RUNNER).
             let shouldInvalidate = false;
             let reason = "";
             const isSwingFamily = trade.trade_type === "SWING" || trade.trade_type === "RUNNER" || opp?.source === "agent-swing" || ["4h", "1d", "1w"].includes(opp?.timeframe?.toLowerCase());
              
             if (isOpposite && isHighConviction) {
                 if (isSwingFamily) {
                     // Only invalidate if the opposing signal is also from a Swing agent or macro 1D/4H timeframe
                     if (latestSignal.source === "agent-swing" || latestSignal.timeframe === "1d" || latestSignal.timeframe === "4h") {
                         shouldInvalidate = true;
                         reason = "AI Macro Trend Reversal (Confirmed Opposing S/A-Tier Swing Setup)";
                     }
                 } else {
                     shouldInvalidate = true;
                     reason = "AI Trend Reversal Invalidation (Confirmed Opposing S/A-Tier Setup)";
                 }
             }
             
             if (shouldInvalidate) {
                 console.log(`[Position Manager] AI-Driven Invalidation triggered for ${trade.symbol}! ${reason}. Cancelling ${isPendingOrder ? "pending order" : "position"} ${orderId}.`);
                 
                 const actionType = isPendingOrder ? "ORDER_CANCEL" : "POSITION_CLOSE_ID";
                 const payload: any = { actionType };
                 if (isPendingOrder) {
                     payload.orderId = orderId;
                 } else {
                     payload.positionId = orderId;
                 }

                 if (isVpsAlive && !isPendingOrder) {
                     // Route to VPS
                     if (trade.status !== "VPS_CLOSE") {
                         await supabase.from("user_trades").update({ status: "VPS_CLOSE", error_message: `Closed by Position Manager: ${reason}` }).eq("meta_api_order_id", orderId);
                         moves.push({ symbol: trade.symbol, action: `AI Trend Reversal Close (VPS Routed)`, from: 0, to: 0 });
                     }
                     continue; // Skip trailing stop logic and move to next trade
                 } else {
                     // Fallback to MetaAPI
                     if (trade.status !== "CLOSED") {
                         const closeRes = await metaApiTrade(payload);
                         if (!closeRes.ok) await auditBrokerFailure(supabase, `AI invalidation close ${orderId}`, payload, closeRes);
                         if (closeRes.ok) {
                             await supabase.from("user_trades").update({ status: "CLOSED", error_message: `Closed by Position Manager: ${reason}` }).eq("meta_api_order_id", orderId);
                             moves.push({ symbol: trade.symbol, action: `AI Trend Reversal Close (${isPendingOrder ? 'Order' : 'Position'})`, from: 0, to: 0 });
                         }
                     }
                     continue; // Skip trailing stop logic and move to next trade
                 }
             }
          }
          // --- END AI OPPOSING SIGNAL INVALIDATION CHECK ---

          // --- 1B. 20-BAR ANTICIPATION HORIZON / TIME-TO-LIVE (Trading Central Methodology) ---
          const tradeCreatedAt = new Date(trade.created_at || opp.created_at).getTime();
          const ageMs = Date.now() - tradeCreatedAt;
          const tf = opp.timeframe?.toLowerCase() || "30m";
          const barDurationMs = tf === "1d" ? 24 * 60 * 60 * 1000 : (tf === "4h" ? 4 * 60 * 60 * 1000 : 30 * 60 * 1000);
          const barsElapsed = ageMs / barDurationMs;

          if (isPendingOrder && barsElapsed >= 20) {
            console.log(`[Position Manager] 20-Bar Horizon Expired for pending order ${orderId} on ${trade.symbol} (${barsElapsed.toFixed(1)} bars elapsed). Cancelling.`);
            const payload = { actionType: "ORDER_CANCEL", orderId };
            if (isVpsAlive) {
              await supabase.from("user_trades").update({ status: "VPS_CLOSE", error_message: "Expired: 20-Bar Anticipation Horizon reached" }).eq("meta_api_order_id", orderId);
            } else {
              const cancelRes = await metaApiTrade(payload);
              if (!cancelRes.ok) {
                // Leave the row as-is so the next sweep retries the cancel.
                await auditBrokerFailure(supabase, `20-bar horizon cancel ${orderId}`, payload, cancelRes);
                errors.push(`${trade.symbol} ${orderId}: horizon cancel failed (MetaAPI ${cancelRes.status})`);
                continue;
              }
              await supabase.from("user_trades").update({ status: "CLOSED", error_message: "Expired: 20-Bar Anticipation Horizon reached" }).eq("meta_api_order_id", orderId);
            }
            moves.push({ symbol: trade.symbol, action: "20-Bar Horizon Pending Order Expiration", from: 0, to: 0 });
            continue;
          }

          // --- 1B-2. STRUCTURAL INVALIDATION OF PENDING LIMIT ORDERS ---
          // If market price breaches the invalidation pivot BEFORE the pending limit order is filled,
          // cancel the pending order immediately to prevent getting filled into toxic adverse momentum.
          const ptiSnap = ptiMap.get(trade.symbol);
          const pivotPoint = opp.stop_plan_json?.stop || opp.stop_plan_json?.initial;
          if (isPendingOrder && ptiSnap && ptiSnap.c && pivotPoint) {
            const isLong = tradeSide === "LONG";
            const breachedPivot = isLong ? (ptiSnap.c <= pivotPoint) : (ptiSnap.c >= pivotPoint);
            if (breachedPivot) {
              console.log(`[Position Manager] Structural Invalidation for pending order ${orderId} on ${trade.symbol}! Market breached Pivot ${pivotPoint} (Current: ${ptiSnap.c}). Cancelling toxic pending order.`);
              const payload = { actionType: "ORDER_CANCEL", orderId };
              if (isVpsAlive) {
                await supabase.from("user_trades").update({ status: "VPS_CLOSE", error_message: `Structural Invalidation: Market breached Pivot ${pivotPoint} prior to fill` }).eq("meta_api_order_id", orderId);
              } else {
                const cancelRes = await metaApiTrade(payload);
                if (!cancelRes.ok) {
                  // Leave the row as-is so the next sweep retries the cancel.
                  await auditBrokerFailure(supabase, `Structural invalidation cancel ${orderId}`, payload, cancelRes);
                  errors.push(`${trade.symbol} ${orderId}: structural cancel failed (MetaAPI ${cancelRes.status})`);
                  continue;
                }
                await supabase.from("user_trades").update({ status: "CLOSED", error_message: `Structural Invalidation: Market breached Pivot ${pivotPoint} prior to fill` }).eq("meta_api_order_id", orderId);
              }
              moves.push({ symbol: trade.symbol, action: "Structural Invalidation Pending Order Cancel", from: 0, to: 0 });
              continue;
            }
          }

          // --- 1C. BAR-CLOSE PIVOT INVALIDATION (Trading Central Methodology) ---
          if (!isPendingOrder && ptiSnap && ptiSnap.c && pivotPoint) {
            const isLong = tradeSide === "LONG";
            const candleClosedBeyondPivot = isLong ? (ptiSnap.c < pivotPoint) : (ptiSnap.c > pivotPoint);
            
            if (candleClosedBeyondPivot) {
              console.log(`[Position Manager] Bar-Close Pivot Invalidation triggered for ${trade.symbol}! Closed at ${ptiSnap.c} beyond Pivot ${pivotPoint}. Closing position ${orderId}.`);
              const actionType = "POSITION_CLOSE_ID";
              const payload = { actionType, positionId: orderId };
              
              if (isVpsAlive && trade.status !== "VPS_CLOSE") {
                await supabase.from("user_trades").update({ status: "VPS_CLOSE", error_message: `Bar-Close Pivot Invalidation (Closed at ${ptiSnap.c} beyond Pivot ${pivotPoint})` }).eq("meta_api_order_id", orderId);
                moves.push({ symbol: trade.symbol, action: "Bar-Close Pivot Invalidation (VPS Routed)", from: 0, to: 0 });
              } else if (trade.status !== "CLOSED") {
                const closeRes = await metaApiTrade(payload);
                if (!closeRes.ok) await auditBrokerFailure(supabase, `Bar-close pivot close ${orderId}`, payload, closeRes);
                if (closeRes.ok) {
                  await supabase.from("user_trades").update({ status: "CLOSED", error_message: `Bar-Close Pivot Invalidation (Closed at ${ptiSnap.c} beyond Pivot ${pivotPoint})` }).eq("meta_api_order_id", orderId);
                  moves.push({ symbol: trade.symbol, action: "Bar-Close Pivot Invalidation", from: 0, to: 0 });
                }
              }

              // --- 1D. POST-INVALIDATION CLEAN CLOSURE (Anti-Whipsaw Gate) ---
              // Deactivated blind instant market flips upon stop-out.
              // Professional execution standards mandate exiting cleanly without churning the spread.
              // Research agents (agent-day / agent-swing) evaluate fresh setups on subsequent bar closes.
              console.log(`[Position Manager] Trade ${trade.symbol} (${orderId}) invalidated on bar close beyond pivot ($${pivotPoint}). Closed cleanly; instant flip suppressed to prevent whipsaw.`);

              continue;
            }
          }

          if (isPendingOrder) {
             continue; // Skip all remaining trailing stop/leveraging logic for pending orders
          }

          const getDecimals = (sym: string) => {
            if (["US30", "NAS100", "SPX500", "GER30", "BTCUSD", "ETHUSD", "XAUUSD", "XAGUSD", "UKOIL", "US500", "USTEC", "DE30", "JP225"].includes(sym)) return 2;
            if (sym.endsWith("JPY")) return 3;
            return 5;
          };

          const getMinFrictionBuffer = (sym: string, dec: number, risk: number) => {
            let minPts = 0;
            if (sym === "BTCUSD") minPts = 35.0;
            else if (sym === "ETHUSD") minPts = 3.0;
            else if (["US30", "NAS100", "SPX500", "GER30", "JP225", "DE30", "USTEC", "US500"].includes(sym)) minPts = 1.00;
            else if (sym.includes("XAU") || sym.includes("XAG")) minPts = 0.50;
            else if (sym.includes("OIL")) minPts = 0.10;
            else if (dec === 3) minPts = 0.020;
            else minPts = 0.00025;
            return Math.max(risk * 0.05, minPts);
          };

          // --- 2. AUTONOMOUS DE-LEVERAGING (Emergency Trimming) ---
          if (!isSolvent && trade.status === "OPEN") {
             const profit = Number(position.profit) || 0;
             const currentVol = Number(position.volume) || 0.01;
             const entryPrice = Number(trade.open_price) || Number(position.openPrice) || opp.entry_plan_json?.price || opp.entry_plan_json?.entry_price;
             
             if (profit > 0 && entryPrice) {
                 const isLong = tradeSide === "LONG";
                 const dec = getDecimals(trade.symbol);
                 const origStop = opp.stop_plan_json?.stop || entryPrice * 0.99;
                 const risk = Math.abs(entryPrice - origStop);
                 const buffer = getMinFrictionBuffer(trade.symbol, dec, risk);
                 const beSl = Number((isLong ? entryPrice + buffer : entryPrice - buffer).toFixed(dec));

                 // Profitable: Move SL to Breakeven + Buffer
                 console.log(`[Position Manager] DE-LEVERAGING: Moving SL to Breakeven for ${orderId} @ ${beSl}`);
                 const currentTp = position.takeProfit || opp.take_profit_json?.tp;
                 
                 const oppId = opp?.id || trade.opportunity_id;
                 if (oppId) {
                   const updatedStopJson = { ...(opp?.stop_plan_json || {}), stop: beSl };
                   await supabase.from("trade_opportunities").update({ stop_plan_json: updatedStopJson }).eq("id", oppId);
                 }

                 if (!isVpsAlive) {
                   const modifyPayload: any = { actionType: "POSITION_MODIFY", positionId: orderId, stopLoss: beSl };
                   if (currentTp) modifyPayload.takeProfit = currentTp;
                   const modRes = await metaApiTrade(modifyPayload);
                   if (!modRes.ok) await auditBrokerFailure(supabase, `De-leveraging BE modify ${orderId}`, modifyPayload, modRes);
                 }
             } else if (currentVol > 0.01) {
                 // Losing: Partial Close by 50%
                 console.log(`[Position Manager] DE-LEVERAGING: Partially closing 50% of ${orderId} (${trade.symbol}).`);
                 const newVol = Math.max(0.01, roundLots(currentVol / 2, 0.01, "floor"));
                 const closeVol = roundLots(currentVol - newVol, 0.01, "round");
                 if (closeVol >= 0.01) {
                   const partialReq = { actionType: "POSITION_CLOSE_ID", positionId: orderId, volume: closeVol };
                   const partialRes = await metaApiTrade(partialReq);
                   if (!partialRes.ok) await auditBrokerFailure(supabase, `De-leveraging partial close ${orderId}`, partialReq, partialRes);
                 }
             }
             continue; // Skip all other logic to avoid conflicting modifications
          }

          // --- 3. END OF DAY (EOD) SCALP LIQUIDATION ---
          // Cash Equity & Index Day Scalps: 4 PM NY cash close terminates intraday equity cash liquidity.
          // 24/7 Forex and Crypto do not close at 4 PM NY; force-liquidating them at 20:00 UTC prematurely kills trades at the day's low.
          // For Forex/Crypto: If profitable, move to Breakeven; if negative, let the position run its structural stop/horizon.
          if (isEodScalp && opp.timeframe === "30m") {
            const isCashSessionAsset = isUsEquity(trade.symbol) || isIndex(trade.symbol);
            const profit = Number(position.profit) || 0;
            const entryPrice = opp.entry_plan_json?.price || opp.entry_plan_json?.entry_price;

            if (profit > 0 && entryPrice) {
              const isLong = tradeSide === "LONG";
              const dec = getDecimals(trade.symbol);
              const origStop = opp.stop_plan_json?.stop || entryPrice * 0.99;
              const risk = Math.abs(entryPrice - origStop);
              const buffer = getMinFrictionBuffer(trade.symbol, dec, risk);
              const beSl = Number((isLong ? entryPrice + buffer : entryPrice - buffer).toFixed(dec));

              console.log(`[Position Manager] EOD PROFIT LOCK: Moving SL to Breakeven for ${orderId} (${trade.symbol}) @ ${beSl}`);
              const currentTp = position.takeProfit || opp.take_profit_json?.tp;

              const oppId = opp?.id || trade.opportunity_id;
              if (oppId) {
                const updatedStopJson = { ...(opp?.stop_plan_json || {}), stop: beSl };
                await supabase.from("trade_opportunities").update({ stop_plan_json: updatedStopJson }).eq("id", oppId);
              }

              if (!isVpsAlive) {
                const modifyPayload: any = { actionType: "POSITION_MODIFY", positionId: orderId, stopLoss: beSl };
                if (currentTp) modifyPayload.takeProfit = currentTp;
                const modRes = await metaApiTrade(modifyPayload);
                if (!modRes.ok) await auditBrokerFailure(supabase, `EOD BE modify ${orderId}`, modifyPayload, modRes);
              }
              continue;
            }

            if (isCashSessionAsset) {
              console.log(`[Position Manager] EOD CASH SESSION LIQUIDATION: Closing Scalp ${orderId} for ${trade.symbol} at ${nyHour}:00 NY Time.`);
              try {
                if (isVpsAlive) {
                  await supabase.from("user_trades").update({ status: "VPS_CLOSE", error_message: "EOD Liquidation (4 PM NY Cash Close)" }).eq("meta_api_order_id", orderId);
                } else {
                  const eodReq = { actionType: "POSITION_CLOSE_ID", positionId: orderId };
                  const eodRes = await metaApiTrade(eodReq);
                  if (eodRes.ok) {
                    await supabase.from("user_trades").update({ status: "CLOSED", error_message: "EOD Liquidation (4 PM NY Cash Close)", close_price: position.currentPrice, profit_usd: position.profit }).eq("meta_api_order_id", orderId);
                  } else {
                    await auditBrokerFailure(supabase, `EOD liquidation ${orderId}`, eodReq, eodRes);
                    errors.push(`${trade.symbol} ${orderId}: EOD liquidation failed (MetaAPI ${eodRes.status})`);
                  }
                }
              } catch (e) {
                console.error(`[Position Manager] Failed EOD liquidation for ${orderId}:`, e);
              }
              continue; // Skip trailing stop logic
            } else {
              // 24-hour FX / Crypto: Do not market dump at 4 PM NY close; allow trade to honor structural stop and 20-bar horizon
              console.log(`[Position Manager] EOD Session Bypass: ${trade.symbol} is a 24-hour liquid instrument. Retaining position with structural stop intact.`);
            }
          }

          // --- 3. TRAILING STOP LOGIC ---

          const entryPrice = Number(trade.open_price) || Number(position.openPrice) || opp.entry_plan_json?.price || opp.entry_plan_json?.entry_price;
          const originalSl = opp.stop_plan_json?.initial || opp.stop_plan_json?.stop;
          const originalTp = opp.take_profit_json?.tp;

          if (!entryPrice || !originalSl) continue;

          const currentPrice = Number(position.currentPrice);
          const currentSl = Number(position.stopLoss) || originalSl;
          const profit = Number(position.profit) || 0;
          const riskDist = Math.abs(entryPrice - originalSl);
          
          if (riskDist === 0) continue;

          const isLong = tradeSide === "LONG";
          



          const priceMoveInR = isLong
            ? (currentPrice - entryPrice) / riskDist
            : (entryPrice - currentPrice) / riskDist;

          const decimals = getDecimals(trade.symbol);
          const atr = atrCache.get(trade.symbol) || riskDist;
          const minBuffer = getMinFrictionBuffer(trade.symbol, decimals, riskDist);
          let newSl: number | null = null;
          let actionName = "";

          const tp1 = opp.take_profit_json?.tp1 || opp.take_profit_json?.tp;

          // 1. Dynamic Chandelier ATR Trailing & Stepped R-Locks for RUNNER legs
          if (trade.trade_type === "RUNNER") {
            const chandelierSl = isLong ? currentPrice - (atr * 2.0) : currentPrice + (atr * 2.0);

            // Stepped Guaranteed Profit Floors
            let steppedFloor: number | null = null;
            let floorLabel = "";

            if (priceMoveInR >= 3.0) {
              steppedFloor = isLong ? entryPrice + (riskDist * 2.0) : entryPrice - (riskDist * 2.0);
              floorLabel = "LOCK_IN_2R";
            } else if (priceMoveInR >= 2.0) {
              steppedFloor = isLong ? entryPrice + (riskDist * 1.25) : entryPrice - (riskDist * 1.25);
              floorLabel = "LOCK_IN_1.25R";
            } else if (priceMoveInR >= 1.5) {
              steppedFloor = isLong ? entryPrice + (riskDist * 0.75) : entryPrice - (riskDist * 0.75);
              floorLabel = "LOCK_IN_0.75R";
            } else if (priceMoveInR >= 1.0 || (tp1 && (isLong ? currentPrice >= tp1 : currentPrice <= tp1))) {
              steppedFloor = isLong ? entryPrice + minBuffer : entryPrice - minBuffer;
              floorLabel = "BREAK_EVEN_PROTECTED";
            }

            let candidateSl: number | null = null;
            if (steppedFloor !== null) {
              // Take the most favorable stop level between Chandelier ATR trail and the stepped profit floor
              candidateSl = isLong
                ? Math.max(chandelierSl, steppedFloor)
                : Math.min(chandelierSl, steppedFloor);
            } else if (priceMoveInR >= 1.0) {
              candidateSl = chandelierSl;
            }

            if (candidateSl !== null) {
              const formattedCandidate = Number(candidateSl.toFixed(decimals));
              const isImprovement = isLong ? formattedCandidate > currentSl : formattedCandidate < currentSl;
              const isSafeFromOriginal = isLong ? formattedCandidate >= originalSl : formattedCandidate <= originalSl;

              if (isImprovement && isSafeFromOriginal) {
                newSl = formattedCandidate;
                actionName = `CHANDELIER_RUNNER_${floorLabel || 'TRAIL'} (+${priceMoveInR.toFixed(1)}R)`;
              }
            }
          } else {
            // 2. Multi-Stage Stepped R-Locks for SWING / QUICK_EXIT legs
            if (priceMoveInR >= 3.0) {
              const lockSl = isLong
                ? Number((entryPrice + (riskDist * 2.0)).toFixed(decimals))
                : Number((entryPrice - (riskDist * 2.0)).toFixed(decimals));
              const isImprovement = isLong ? lockSl > currentSl : lockSl < currentSl;
              if (isImprovement) {
                newSl = lockSl;
                actionName = `LOCK_IN_2R (profit +${priceMoveInR.toFixed(1)}R)`;
              }
            } else if (priceMoveInR >= 2.0) {
              const lockSl = isLong
                ? Number((entryPrice + (riskDist * 1.0)).toFixed(decimals))
                : Number((entryPrice - (riskDist * 1.0)).toFixed(decimals));
              const isImprovement = isLong ? lockSl > currentSl : lockSl < currentSl;
              if (isImprovement) {
                newSl = lockSl;
                actionName = `LOCK_IN_1R (profit +${priceMoveInR.toFixed(1)}R)`;
              }
            } else if (priceMoveInR >= 1.5) {
              const lockSl = isLong
                ? Number((entryPrice + (riskDist * 0.5)).toFixed(decimals))
                : Number((entryPrice - (riskDist * 0.5)).toFixed(decimals));
              const isImprovement = isLong ? lockSl > currentSl : lockSl < currentSl;
              if (isImprovement) {
                newSl = lockSl;
                actionName = `LOCK_IN_0.5R (profit +${priceMoveInR.toFixed(1)}R)`;
              }
            } else if (priceMoveInR >= 1.0 || (tp1 && (isLong ? currentPrice >= tp1 : currentPrice <= tp1))) {
              const beSl = Number((isLong ? entryPrice + minBuffer : entryPrice - minBuffer).toFixed(decimals));
              const isImprovement = isLong ? beSl > currentSl : beSl < currentSl;
              if (isImprovement) {
                newSl = beSl;
                actionName = `BREAKEVEN_1.0R_OR_TP1 (profit +${priceMoveInR.toFixed(1)}R)`;
              }
            } else if (barsElapsed >= 20 && profit > 0 && priceMoveInR >= 0.50) {
              const beSl = Number((isLong ? entryPrice + minBuffer : entryPrice - minBuffer).toFixed(decimals));
              const isImprovement = isLong ? beSl > currentSl : beSl < currentSl;
              if (isImprovement) {
                newSl = beSl;
                actionName = `20_BAR_THESIS_DECAY_BE (aged ${barsElapsed.toFixed(1)} bars)`;
              }
            }
          }

          if (newSl !== null) {
            // Guard: Prevent moving SL within the noise floor / minimum safe distance from current market price
            const minSafeDist = MIN_DISTANCES[trade.symbol] || 0;
            const distToMarket = Math.abs(currentPrice - newSl);
            if (minSafeDist > 0 && distToMarket < minSafeDist) {
              console.log(`[Position Manager] Skipping SL move for ${trade.symbol}: distance to market (${distToMarket.toFixed(decimals)}) < min safe distance (${minSafeDist}).`);
              newSl = null;
            }
          }

          if (newSl !== null) {
            console.log(`[Position Manager] ${trade.symbol} ${orderId}: ${actionName} — SL ${currentSl} → ${newSl}`);
            
            const targetOppId = opp?.id || trade.opportunity_id;
            if (isVpsAlive) {
                // --- VPS EA ROUTING: Save modification to DB instead of MetaAPI ---
                if (targetOppId) {
                  const { data: currentOpp } = await supabase.from("trade_opportunities").select("stop_plan_json").eq("id", targetOppId).maybeSingle();
                  if (currentOpp) {
                     const updatedJson = { ...currentOpp.stop_plan_json, stop: newSl };
                     const modRes = await supabase.from("trade_opportunities").update({ stop_plan_json: updatedJson }).eq("id", targetOppId);
                     
                     if (!modRes.error) {
                       moves.push({ symbol: trade.symbol, action: actionName + " (VPS)", from: currentSl, to: newSl });
                     } else {
                       errors.push(`${trade.symbol} ${orderId}: modify failed (DB Error)`);
                     }
                  }
                } else {
                  moves.push({ symbol: trade.symbol, action: actionName + " (VPS - unmapped opp)", from: currentSl, to: newSl });
                }
            } else {
                // --- METAAPI FAILOVER ---
                const currentTp = position.takeProfit || originalTp;
                const modifyPayload: any = { actionType: "POSITION_MODIFY", positionId: orderId, stopLoss: newSl };
                if (currentTp) modifyPayload.takeProfit = currentTp;

                const modRes = await metaApiTrade(modifyPayload);
                if (modRes.ok) {
                    if (targetOppId) {
                      const { data: currentOpp } = await supabase.from("trade_opportunities").select("stop_plan_json").eq("id", targetOppId).maybeSingle();
                      if (currentOpp) {
                         const updatedJson = { ...currentOpp.stop_plan_json, stop: newSl };
                         await supabase.from("trade_opportunities").update({ stop_plan_json: updatedJson }).eq("id", targetOppId);
                      }
                    }
                    moves.push({ symbol: trade.symbol, action: actionName + " (MetaAPI Failover)", from: currentSl, to: newSl });
                } else {
                    errors.push(`${trade.symbol} ${orderId}: modify failed (MetaAPI Error)`);
                }
            }
          }

          await new Promise(r => setTimeout(r, 100));
        } catch (err: any) {
          errors.push(`${orderId}: ${err.message}`);
        }
      }

      if (moves.length > 0) {
        const TG_TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
        const TG_CHAT = Deno.env.get("TELEGRAM_CHAT_ID") ?? "";
        if (TG_TOKEN && TG_CHAT) {
          const lines = [`📐 <b>Position Manager — SL Updates</b>`, ``, ...moves.map(m => `• <b>${m.symbol}</b> ${m.action}: ${m.from} → <b>${m.to}</b>`)];
          if (errors.length > 0) lines.push(``, `⚠️ ${errors.length} errors`);
          await fetchWithTimeout(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ chat_id: TG_CHAT, text: lines.join("\n"), parse_mode: "HTML" }),
          }).catch(() => {});
        }
      }

      return new Response(JSON.stringify({
        evaluated: orderMap.size,
        moves: moves.length,
        errors: errors.length,
        errorList: errors,
        details: moves
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }


    let signal: any = null;
    const isManual = payload.action === "MANUAL_EXECUTION";
    let claimFromStatuses: string[];

    if (isManual) {
      if (!payload.opportunity_id || !UUID_RE.test(payload.opportunity_id)) {
        return jsonResponse({ ok: false, error: "Missing or invalid opportunity_id" }, 400);
      }
      const { data: oppData } = await supabase.from("trade_opportunities").select("*").eq("id", payload.opportunity_id).maybeSingle();
      if (!oppData) return jsonResponse({ ok: false, error: "Signal not found" }, 404);
      signal = oppData;
      // Manual execution may only (re)open a live signal, never resurrect a terminal one.
      if (!MANUAL_EXECUTABLE_STATUSES.includes(signal.status)) {
        return jsonResponse({ ok: false, error: `Signal is ${signal.status}; manual execution is only allowed from ${MANUAL_EXECUTABLE_STATUSES.join(", ")}` }, 409);
      }
      claimFromStatuses = MANUAL_EXECUTABLE_STATUSES;
      console.log(`[Manual Execution] ${signal.symbol} (ID: ${signal.id}, status ${signal.status}) requested by admin ${payload.requested_by}.`);
    } else {
      if (payload.type !== "INSERT" && payload.type !== "UPDATE") return new Response("Ignored non-actionable webhook", { status: 200 });
      if (payload.table && payload.table !== "trade_opportunities") return new Response("Ignored webhook for other table", { status: 200 });
      const oldSignal = (payload as any).old_record;
      if (payload.type === "UPDATE" && oldSignal && oldSignal.status === "APPROVED") {
        return new Response("Signal was already approved. Ignoring.", { status: 200 });
      }
      // The body only decides whether to look; the DB row decides what to execute.
      if (!payload.record?.id || payload.record?.status !== "APPROVED") {
        return new Response("Signal not approved.", { status: 200 });
      }
      const { data: oppData } = await supabase.from("trade_opportunities").select("*").eq("id", payload.record.id).maybeSingle();
      if (!oppData) return new Response("Signal not found", { status: 200 });
      signal = oppData;
      if (signal.status !== "APPROVED") {
        return new Response("Signal not approved.", { status: 200 });
      }
      claimFromStatuses = ["APPROVED"];
    }

    // --- IDEMPOTENCY: never fan out the same opportunity twice ---
    const { data: priorTrades, error: priorTradesError } = await supabase
      .from("user_trades")
      .select("id")
      .eq("opportunity_id", signal.id)
      .limit(1);
    if (priorTradesError) {
      throw new Error(`Idempotency check failed: ${priorTradesError.message}`);
    }
    if (priorTrades && priorTrades.length > 0) {
      console.log(`[Execution Desk] ${signal.symbol} (${signal.id}) already has user_trades. Ignoring duplicate execution request.`);
      return jsonResponse({ ok: true, message: "Already executed for this opportunity" });
    }

    // Atomic claim: exactly one invocation moves the signal out of its executable status.
    const { data: claimRows, error: claimError } = await supabase
      .from("trade_opportunities")
      .update(isManual ? { status: IN_PROGRESS_STATUS, closed_at: null } : { status: IN_PROGRESS_STATUS })
      .eq("id", signal.id)
      .in("status", claimFromStatuses)
      .select("id");
    if (claimError) {
      throw new Error(`Failed to claim opportunity ${signal.id}: ${claimError.message}`);
    }
    if (!claimRows || claimRows.length === 0) {
      console.log(`[Execution Desk] ${signal.symbol} (${signal.id}) already being processed by another invocation.`);
      return jsonResponse({ ok: true, message: "Already processing" });
    }
    claimedSignalId = signal.id;
    // Restoring to APPROVED would re-fire the DB webhook (retry loop), so automated failures park as REJECTED.
    claimRestoreStatus = isManual && signal.status !== "APPROVED" ? signal.status : "REJECTED";
    const claimedFromStatus = signal.status;
    signal.status = IN_PROGRESS_STATUS;

    if (isManual) {
      await insertAuditLog(supabase, {
        actor_type: "ADMIN",
        actor_id: payload.requested_by,
        action: "MANUAL_EXECUTION_REQUESTED",
        entity_type: "research",
        entity_id: signal.id,
        payload_json: { symbol: signal.symbol, previous_status: claimedFromStatus, allocated_user_id: payload.user_id ?? null },
      });
    }

    const rejectSignal = async (reason: string) => {
      await supabase.from("trade_opportunities").update({
        status: "REJECTED",
        ai_summary: (signal.ai_summary || "") + "\n\n[Execution Desk] " + reason,
        ai_risks: reason,
        closed_at: new Date().toISOString(),
      }).eq("id", signal.id);
      console.log(`[Execution Desk] Rejected ${signal.symbol}: ${reason}`);
      return jsonResponse({ ok: true, success: true, message: reason });
    };

    // --- SIDE NORMALIZATION (DB constraint is LONG/SHORT; BUY/SELL tolerated, anything else rejected) ---
    const normalizedSide = tryNormalizeSide(signal.side);
    if (!normalizedSide) {
      return await rejectSignal(`Rejected: invalid trade side ${JSON.stringify(signal.side)}.`);
    }
    signal.side = normalizedSide;
    const isLongSignal = normalizedSide === "LONG";

    // AI Tier Filtering for PAMM (Autopilot only trades S & A Tier unless manually overridden)
    const signalTier = (() => {
      const summary = signal.ai_summary || "";
      const match = summary.match(/(S|A|B|C)-Tier/m);
      return match ? `${match[1]}-Tier` : null;
    })();

    if (!isManual && (signalTier === "C-Tier" || signalTier === "B-Tier")) {
      console.log(`[PAMM Router] Skipping PAMM execution for ${signalTier} signal (Minimum A-Tier required).`);
      const rejectReason = `Rejected: Minimum A-Tier required for Auto-Execution (Found ${signalTier}).`;
      await supabase.from("trade_opportunities").update({ status: "REJECTED", ai_summary: signal.ai_summary + "\n\n[Execution Desk] " + rejectReason, ai_risks: rejectReason }).eq("id", signal.id);
      return jsonResponse({ ok: true, message: `Skipped execution for ${signalTier}` });
    }

    // === EXECUTION GUARD: TIME OF DAY KILL ZONE ===
    // Prevent automated execution during Asian session (22:00 - 06:00 UTC) for non-Asian pairs to avoid low volume chop
    // Swing trades, Asian/Pacific assets (USDJPY, AUDUSD, NZDUSD, JP225), and 24/7 Crypto are fully permitted
    const isSwingTrade = signal.source === "agent-swing" || signal.source_agent === "agent-swing" || ["4h", "1d", "1w"].includes(signal.timeframe?.toLowerCase()) || signal.ai_summary?.includes("[SWING]");
    const isAsianAsset = isAsianOrPacificAsset(signal.symbol);
    if (!isManual && !isSwingTrade && !isAsianAsset) {
      const currentHourUTC = new Date().getUTCHours();
      if (currentHourUTC >= 22 || currentHourUTC < 6) {
        console.log(`[PAMM Router] Execution blocked: Inside Asian Session Kill Zone (${currentHourUTC}:00 UTC) for non-Asian asset ${signal.symbol}.`);
        const rejectReason = `Rejected: Inside Asian Session Kill Zone (${currentHourUTC}:00 UTC). (Only bypassed for Swing Trades & Asian/Pacific assets)`;
        await supabase.from("trade_opportunities").update({ status: "REJECTED", ai_summary: signal.ai_summary + "\n\n[Execution Desk] " + rejectReason, ai_risks: rejectReason }).eq("id", signal.id);
        return jsonResponse({ ok: true, message: `Blocked by Kill Zone filter at ${currentHourUTC}:00 UTC` });
      }
    }

    // Fetch all active funded users in the PAMM
    const { data: users, error: usersError } = await supabase
      .from("user_risk_settings")
      .select("*")
      .gt("portfolio_capital", 0);

    // Fetch Global Pyramiding with House Money (PHM) Settings
    const { data: sysSettings } = await supabase.from("system_settings").select("value").eq("key", "phm_settings").maybeSingle();
    const phmSettings = sysSettings?.value || { active: false, floor_capital: 0, risk_pct: 0.01 };

    if (usersError || !users || users.length === 0) {
      const rejectReason = `Rejected: No funded PAMM users found.`;
      await supabase.from("trade_opportunities").update({ status: "REJECTED", ai_summary: signal.ai_summary + "\n\n[Execution Desk] " + rejectReason, ai_risks: rejectReason }).eq("id", signal.id);
      return jsonResponse({ ok: true, message: "No funded PAMM users found." });
    }

    // Prepare execution parameters
    const entryPlan = signal.entry_plan_json || {};
    const stopPlan = signal.stop_plan_json || {};
    let defaultEntryPrice = Number(entryPlan.price || entryPlan.entry_price || entryPlan.limit_price);
    const scaledEntries: { price: number; weight: number }[] = (
      Array.isArray(entryPlan.scaled_entries) && entryPlan.scaled_entries.length > 0
        ? entryPlan.scaled_entries
        : [{ price: defaultEntryPrice, weight: 1.0 }]
    ).map((se: any) => ({ price: Number(se?.price), weight: Number(se?.weight) || 1.0 }));
    let stopLoss = Number(stopPlan.stop || stopPlan.stop_price);
    let takeProfit: any = Number(signal.take_profit_json?.tp || signal.take_profit_json?.tp_price) || undefined;

    // === HARD GUARD: NEVER EXECUTE WITHOUT A VALID STOP LOSS ===
    // Entry and stop must be finite and > 0, and the stop must be on the loss side for the direction.
    // A missing/garbage stop used to yield NaN risk and fall through to minimum-lot sizing.
    for (const entryCandidate of [defaultEntryPrice, ...scaledEntries.map((se) => se.price)]) {
      const slCheck = validateStopLoss(signal.side, entryCandidate, stopLoss);
      if (!slCheck.valid) {
        return await rejectSignal(`Rejected: invalid stop-loss plan (${slCheck.reason}). No order sent.`);
      }
    }

    // === EXECUTION GUARD: DYNAMIC ATR STOP LOSS FLOOR ===
    // Prevent stop losses that are too tight to survive market noise.
    // For Swing Trades, enforce floor against 1.25x Daily ATR rather than 30m ATR.
    // Note: Bypassed for Limit Orders since pullback entry is intentionally positioned close to structural invalidation.
    const isLimitOrder = (signal.entry_plan_json?.order_type || "").toUpperCase().includes("LIMIT");
    if (!isManual && !isLimitOrder && defaultEntryPrice && stopLoss) {
      try {
        const tfForAtr = isSwingTrade ? "1D" : "30m";
        const minAtrMultiplier = isSwingTrade ? 1.25 : 1.0;
        const bars = await fetchRecentBars(supabase, signal.symbol, 50);
        if (bars.length >= 14) {
          const rawAtr = computeAtr14(
            bars.map((b: any) => b.h),
            bars.map((b: any) => b.l),
            bars.map((b: any) => b.c)
          );
          const minRequiredRisk = rawAtr * minAtrMultiplier;
          if (minRequiredRisk > 0) {
            const currentRisk = Math.abs(defaultEntryPrice - stopLoss);
            if (currentRisk < minRequiredRisk) {
              const isLong = isLongSignal;
              stopLoss = isLong ? defaultEntryPrice - minRequiredRisk : defaultEntryPrice + minRequiredRisk;
              // Format to 5 decimal places safely
              stopLoss = Number(stopLoss.toFixed(5));
              console.log(`[PAMM Router] Widen Stop Loss: Risk ${currentRisk.toFixed(4)} was less than ${minAtrMultiplier}x ATR (${minRequiredRisk.toFixed(4)} on ${tfForAtr}). Adjusted SL to ${stopLoss}.`);
            }
          }
        }
      } catch (err) {
        console.error(`[PAMM Router] Failed to calculate ATR for SL floor:`, err);
      }
    }

    // === EXECUTION GUARD 1: TP DIRECTION & MULTI-LEG SANITIZATION ===
    // Prevents placing orders where TP (or any TP leg) is on the wrong side of entry.
    // Protects against MT5 Error 10016 (Invalid Stops) across SWING, QUICK_EXIT, and RUNNER legs.
    if (defaultEntryPrice && stopLoss) {
      const isLong = isLongSignal;
      const riskDist = Math.abs(defaultEntryPrice - stopLoss);
      let tpUpdated = false;

      let currentTp = takeProfit;
      let tp1 = signal.take_profit_json?.tp1;
      let tp2 = signal.take_profit_json?.tp2;
      let tp3 = signal.take_profit_json?.tp3;

      if (riskDist > 0) {
        if (isLong) {
          if (!tp1 || tp1 <= defaultEntryPrice) {
            tp1 = Number((defaultEntryPrice + riskDist * 1.0).toFixed(5));
            tpUpdated = true;
          }
          if (!tp2 || tp2 <= tp1) {
            tp2 = Number((tp1 + riskDist * 1.0).toFixed(5));
            tpUpdated = true;
          }
          if (!tp3 || tp3 <= tp2) {
            tp3 = Number((tp2 + riskDist * 1.5).toFixed(5));
            tpUpdated = true;
          }
          if (!currentTp || currentTp <= defaultEntryPrice) {
            currentTp = tp2;
            tpUpdated = true;
          }
        } else {
          if (!tp1 || tp1 >= defaultEntryPrice) {
            tp1 = Number((defaultEntryPrice - riskDist * 1.0).toFixed(5));
            tpUpdated = true;
          }
          if (!tp2 || tp2 >= tp1) {
            tp2 = Number((tp1 - riskDist * 1.0).toFixed(5));
            tpUpdated = true;
          }
          if (!tp3 || tp3 >= tp2) {
            tp3 = Number((tp2 - riskDist * 1.5).toFixed(5));
            tpUpdated = true;
          }
          if (!currentTp || currentTp >= defaultEntryPrice) {
            currentTp = tp2;
            tpUpdated = true;
          }
        }
      }

      if (tpUpdated) {
        console.warn(`[Execution Guard] TP direction mismatch corrected on ${signal.symbol} ${signal.side}! Entry=${defaultEntryPrice}. Corrected TP=${currentTp}, TP1=${tp1}, TP2=${tp2}, TP3=${tp3}.`);
        takeProfit = currentTp;
        const updatedTpJson = {
          ...signal.take_profit_json,
          tp: currentTp,
          tp_price: currentTp,
          tp1,
          tp2,
          tp3
        };
        await supabase.from("trade_opportunities").update({ take_profit_json: updatedTpJson }).eq("id", signal.id);
        signal.take_profit_json = updatedTpJson;
      }
    }

    // === EXECUTION GUARD 1B: SL DIRECTION VALIDATION ===
    // Prevents placing orders where SL is on the wrong side of entry (MT5 Code 10016).
    // A wrong-side stop means the plan is broken: reject instead of mirroring it.
    {
      const slCheck = validateStopLoss(signal.side, defaultEntryPrice, stopLoss);
      if (!slCheck.valid) {
        return await rejectSignal(`Rejected: stop-loss invalid after ATR floor (${slCheck.reason}). No order sent.`);
      }
    }

    // === EXECUTION GUARD 1C: SPREAD BUFFER ON STOP LOSS ===
    // Pushes the Stop Loss slightly wider to prevent broker spread hunting
    if (defaultEntryPrice && stopLoss) {
      const buffer = SPREAD_BUFFERS[signal.symbol] || 0;
      if (buffer > 0) {
        const isLong = isLongSignal;
        const bufferedSl = isLong
          ? Number((stopLoss - buffer).toFixed(5))
          : Number((stopLoss + buffer).toFixed(5));
        console.log(`[Execution Guard] Applying ${buffer} spread buffer to ${signal.symbol} SL. ${stopLoss} → ${bufferedSl}`);
        stopLoss = bufferedSl;
        
        const updatedStopJson = {
          ...signal.stop_plan_json,
          stop: bufferedSl,
          stop_price: bufferedSl
        };
        await supabase.from("trade_opportunities").update({ stop_plan_json: updatedStopJson }).eq("id", signal.id);
        signal.stop_plan_json = updatedStopJson;
      }
    }

    // === EXECUTION GUARD 1D: ORDER FLOW BREAKOUT VOLUME GUARD ===
    // Prevents entering breakout market orders when tick volume is anemic
    const orderTypeStr = (signal.entry_plan_json?.order_type || "Market").toUpperCase();
    if (!isManual && (orderTypeStr.includes("STOP") || signal.ai_summary?.includes("BREAKOUT"))) {
      try {
        const bars = await fetchRecentBars(supabase, signal.symbol, 30);
        if (bars.length >= 10) {
          const recentVol = bars[bars.length - 1]?.v || 1;
          const prevVols = bars.slice(0, -1).map((b: any) => b.v || 1);
          const avgVol = prevVols.reduce((s: number, v: number) => s + v, 0) / prevVols.length || 1;
          const volumeRatio = recentVol / avgVol;

          if (volumeRatio < 0.70) {
            const rejectReason = `[Execution Desk] REJECTED: Low-Volume Fakeout Trap. Breakout tick volume ratio is anemic (${volumeRatio.toFixed(2)}x < 0.70x required).`;
            await supabase.from("trade_opportunities").update({ status: "REJECTED", ai_summary: (signal.ai_summary || "") + "\n\n" + rejectReason, ai_risks: rejectReason }).eq("id", signal.id);
            console.log(`[Execution Desk] Rejected ${signal.symbol} due to anemic breakout volume.`);
            return new Response(JSON.stringify({ success: true, message: "Rejected due to low volume fakeout" }), { status: 200 });
          }
        }
      } catch (err) {
        console.error(`[Execution Desk] Order Flow Guard check failed:`, err);
      }
    }

    // === EXECUTION GUARD 2: MINIMUM SL & TP DISTANCE ===
    // Prevents ultra-tight stops that get swept by spread/volatility.
    if (defaultEntryPrice) {
      const minDist = MIN_DISTANCES[signal.symbol];
      if (minDist) {
        // Validate Stop Loss Distance
        if (stopLoss) {
          const currentSlDist = Math.abs(defaultEntryPrice - stopLoss);
          if (currentSlDist < minDist) {
            const correctedSl = isLongSignal
              ? Number((defaultEntryPrice - minDist).toFixed(5))
              : Number((defaultEntryPrice + minDist).toFixed(5));
            console.warn(`[Execution Guard] SL too tight on ${signal.symbol}: ${currentSlDist.toFixed(5)} < min ${minDist}. Widening from ${stopLoss} → ${correctedSl}.`);
            stopLoss = correctedSl;

            // Persist corrected SL to the DB so MT5 VPS EA receives the widened stop
            const updatedStopJson = {
              ...signal.stop_plan_json,
              stop: correctedSl,
              stop_price: correctedSl
            };
            await supabase.from("trade_opportunities").update({ stop_plan_json: updatedStopJson }).eq("id", signal.id);
            signal.stop_plan_json = updatedStopJson;
          }
        }
        
        // Validate Take Profit Distance
        if (takeProfit) {
          const currentTpDist = Math.abs(takeProfit - defaultEntryPrice);
          if (currentTpDist < minDist) {
            const isLong = isLongSignal;
            const correctedTp = isLong
              ? Number((defaultEntryPrice + minDist).toFixed(5))
              : Number((defaultEntryPrice - minDist).toFixed(5));
            console.warn(`[Execution Guard] TP too close on ${signal.symbol}: ${currentTpDist.toFixed(5)} < min ${minDist}. Widening from ${takeProfit} → ${correctedTp}.`);
            takeProfit = correctedTp;
            
            // Persist corrected TP to the DB
            const updatedTpJson = { 
              ...signal.take_profit_json, 
              tp: correctedTp, 
              tp_price: correctedTp,
              tp1: correctedTp,
              tp2: correctedTp,
              tp3: correctedTp 
            };
            await supabase.from("trade_opportunities").update({ take_profit_json: updatedTpJson }).eq("id", signal.id);
            signal.take_profit_json = updatedTpJson;
          }
        }
      }
    }

    // === EXECUTION GUARD 2B: DYNAMIC ATR LIQUIDITY SWEEP BUFFER ON KEY LEVELS & PIVOTS ===
    // Prevents retail stop-hunting on Trading Central pivot points by buffering stops by >= 0.50x ATR.
    const tcLevels = signal.entry_plan_json?.trading_central_levels;
    const pivotPoint = Number(tcLevels?.pivot_point || signal.stop_plan_json?.initial || 0);
    const atrValue = Number(signal.stop_plan_json?.atr || 0);

    if (pivotPoint > 0 && stopLoss && defaultEntryPrice) {
      const isLong = isLongSignal;
      const dynamicBuffer = atrValue > 0 ? (atrValue * 0.50) : (MIN_DISTANCES[signal.symbol] ? MIN_DISTANCES[signal.symbol] * 0.75 : 0.0015);
      const minLevelBuffer = MIN_DISTANCES[signal.symbol] ? MIN_DISTANCES[signal.symbol] * 0.50 : 0.0010;
      const effectiveBuffer = Math.max(dynamicBuffer, minLevelBuffer);

      if (isLong) {
        const minSafeStop = Number((pivotPoint - effectiveBuffer).toFixed(5));
        if (stopLoss > minSafeStop) {
          console.warn(`[Pivot Liquidity Guard] Stop (${stopLoss}) is within liquidity sweep zone of pivot (${pivotPoint}). Buffering to ${minSafeStop} (-${effectiveBuffer.toFixed(5)}) to protect against false breakouts.`);
          stopLoss = minSafeStop;
          const updatedStopJson = {
            ...signal.stop_plan_json,
            stop: stopLoss,
            stop_price: stopLoss
          };
          await supabase.from("trade_opportunities").update({ stop_plan_json: updatedStopJson }).eq("id", signal.id);
          signal.stop_plan_json = updatedStopJson;
        }
      } else {
        const minSafeStop = Number((pivotPoint + effectiveBuffer).toFixed(5));
        if (stopLoss < minSafeStop) {
          console.warn(`[Pivot Liquidity Guard] Stop (${stopLoss}) is within liquidity sweep zone of pivot (${pivotPoint}). Buffering to ${minSafeStop} (+${effectiveBuffer.toFixed(5)}) to protect against false breakouts.`);
          stopLoss = minSafeStop;
          const updatedStopJson = {
            ...signal.stop_plan_json,
            stop: stopLoss,
            stop_price: stopLoss
          };
          await supabase.from("trade_opportunities").update({ stop_plan_json: updatedStopJson }).eq("id", signal.id);
          signal.stop_plan_json = updatedStopJson;
        }
      }
    }

    // === EXECUTION GUARD 2C: MINIMUM EXPECTED PROFIT HURDLE RATE ===
    // Prevents micro-scalping where expected reward to TP1 is consumed by fixed broker friction ($0.04-$0.05 commission + spread).
    // Gross target distance must be at least 1.0x MIN_DISTANCES[symbol] (e.g. $150 on BTC, $15 on ETH, 30 pts on US30).
    const minHurdleDist = MIN_DISTANCES[signal.symbol];
    if (defaultEntryPrice && minHurdleDist) {
      const tp1 = signal.take_profit_json?.tp1 || signal.take_profit_json?.tp || takeProfit;
      if (tp1) {
        const targetDist = Math.abs(tp1 - defaultEntryPrice);
        if (targetDist < minHurdleDist && !isManual) {
          const rejectReason = `Rejected by Execution Desk: Insufficient Profit Hurdle. Distance to TP1 (${targetDist.toFixed(2)}) is below minimum viable threshold (${minHurdleDist}) for ${signal.symbol}. Micro-scalping into fixed broker commission and spreads destroys expectancy.`;
          await supabase.from("trade_opportunities").update({ 
            status: "REJECTED", 
            ai_summary: (signal.ai_summary || "") + "\n\n[Execution Desk] " + rejectReason, 
            ai_risks: rejectReason,
            closed_at: new Date().toISOString()
          }).eq("id", signal.id);
          console.log(`[Execution Desk] Rejected ${signal.symbol}: ${rejectReason}`);
          return new Response(JSON.stringify({ success: true, message: rejectReason }), { status: 200 });
        }
      }
    }

    // --- MARKET HOURS PRE-FLIGHT CHECK (Universal Broker Guard) ---
    if (!isMarketOpen(signal.symbol)) {
      const rejectReason = `Rejected by Execution Desk: Market is closed for ${signal.symbol}.`;
      await supabase.from("trade_opportunities").update({ 
        status: "REJECTED", 
        ai_summary: (signal.ai_summary || "") + "\n\n[Execution Desk] " + rejectReason, 
        ai_risks: rejectReason,
        closed_at: new Date().toISOString()
      }).eq("id", signal.id);
      console.log(`[Execution Desk] Rejected ${signal.symbol}: Market is closed.`);
      return new Response(JSON.stringify({ success: true, message: `Rejected: Market closed for ${signal.symbol}` }), { status: 200 });
    }

    // --- WEEKEND CRYPTO INTRADAY LIQUIDITY GATE ---
    // Fiat settlement rails (Fedwire/CHIPS/SEPA) close Friday 21:00 UTC to Sunday 18:00 UTC.
    // Intraday crypto setups (< 4h) suffer illiquid books, doubled spreads, and retail chop.
    if (isCrypto(signal.symbol) && !isManual) {
      const now = new Date();
      const day = now.getUTCDay(); // 0 = Sun, 5 = Fri, 6 = Sat
      const hour = now.getUTCHours();
      const isWeekendWindow = (day === 5 && hour >= 21) || (day === 6) || (day === 0 && hour < 18);
      const isIntraday = !["4H", "1D", "4h", "1d"].includes(signal.timeframe || "");

      if (isWeekendWindow && isIntraday) {
        const rejectReason = `Rejected by Execution Desk: Weekend Crypto Liquidity Gate. Intraday setups (< 4h) are locked out between Friday 21:00 UTC and Sunday 18:00 UTC due to low liquidity, retail chop, and widened market-maker spreads.`;
        await supabase.from("trade_opportunities").update({ 
          status: "REJECTED", 
          ai_summary: (signal.ai_summary || "") + "\n\n[Execution Desk] " + rejectReason, 
          ai_risks: rejectReason,
          closed_at: new Date().toISOString()
        }).eq("id", signal.id);
        console.log(`[Execution Desk] Rejected ${signal.symbol}: ${rejectReason}`);
        return new Response(JSON.stringify({ success: true, message: rejectReason }), { status: 200 });
      }
    }

    // --- SYMBOL EXPOSURE & IDEMPOTENCY BURST GUARD ---
    const { data: existingActiveTrades } = await supabase
      .from("user_trades")
      .select("id, opportunity_id, status, created_at, risk_amount")
      .eq("symbol", signal.symbol)
      .neq("opportunity_id", signal.id)
      .in("status", ["OPEN", "PENDING", "VPS_PENDING", "VPS_PROCESSING"]);

    if (existingActiveTrades && existingActiveTrades.length > 0) {
      // 1. Idempotency Lock: If ANY trade for this symbol was dispatched within the last 2 minutes, block duplicate burst firing
      const twoMinsAgo = Date.now() - 2 * 60 * 1000;
      const hasRecentFiring = existingActiveTrades.some((t: any) => new Date(t.created_at).getTime() >= twoMinsAgo);
      if (hasRecentFiring) {
        const rejectReason = `Rejected by Execution Desk: Execution Idempotency Lock. A trade for ${signal.symbol} was dispatched <2m ago. Blocking duplicate burst firing.`;
        await supabase.from("trade_opportunities").update({ 
          status: "REJECTED", 
          ai_summary: (signal.ai_summary || "") + "\n\n[Execution Desk] " + rejectReason, 
          ai_risks: rejectReason,
          closed_at: new Date().toISOString()
        }).eq("id", signal.id);
        console.log(`[Execution Desk] ${rejectReason}`);
        return new Response(JSON.stringify({ success: true, message: rejectReason }), { status: 200 });
      }

      // 2. Distinct Opportunity Lock (if automated)
      if (!isManual) {
        const distinctOpp = existingActiveTrades.some((t: any) => t.opportunity_id !== signal.id);
        if (distinctOpp) {
          const rejectReason = `Rejected by Execution Desk: Active position already exists for ${signal.symbol} (${existingActiveTrades.length} open legs). Preventing duplicate margin exposure.`;
          await supabase.from("trade_opportunities").update({ 
            status: "REJECTED", 
            ai_summary: (signal.ai_summary || "") + "\n\n[Execution Desk] " + rejectReason, 
            ai_risks: rejectReason,
            closed_at: new Date().toISOString()
          }).eq("id", signal.id);
          console.log(`[Execution Desk] ${rejectReason}`);
          return new Response(JSON.stringify({ success: true, message: rejectReason }), { status: 200 });
        }
      }

      // 3. Single-Asset Maximum Committed Risk Cap (Max 2.0% of portfolio across all active legs)
      const totalCommittedRiskOnSym = existingActiveTrades.reduce((sum: number, t: any) => sum + Number(t.risk_amount || 0), 0);
      if (totalCommittedRiskOnSym >= 20.0) {
        const rejectReason = `Rejected by Execution Desk: Single-Asset Risk Budget Saturated. Active committed risk on ${signal.symbol} is $${totalCommittedRiskOnSym.toFixed(2)} (Cap: $20.00 / 2.0%). Additional risk blocked.`;
        await supabase.from("trade_opportunities").update({ 
          status: "REJECTED", 
          ai_summary: (signal.ai_summary || "") + "\n\n[Execution Desk] " + rejectReason, 
          ai_risks: rejectReason,
          closed_at: new Date().toISOString()
        }).eq("id", signal.id);
        console.log(`[Execution Desk] ${rejectReason}`);
        return new Response(JSON.stringify({ success: true, message: rejectReason }), { status: 200 });
      }
    }

    // --- 12-HOUR ASSET STOP-LOSS COOLDOWN GUARD (Anti-Revenge & Cascade Invalidation) ---
    const twelveHoursAgo = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString();
    const { data: recentLosses } = await supabase
      .from("user_trades")
      .select("id, symbol, side, closed_at, status")
      .eq("symbol", signal.symbol)
      .eq("side", signal.side)
      .eq("status", "LOST")
      .gte("closed_at", twelveHoursAgo)
      .order("closed_at", { ascending: false })
      .limit(1);

    if (recentLosses && recentLosses.length > 0) {
      const lastLoss = recentLosses[0];
      const rejectReason = `Rejected by Execution Desk: 12-Hour Stop-Loss Cooldown Active for ${signal.symbol} ${signal.side}. Previous trade stopped out in loss at ${lastLoss.closed_at}. Cooling down to prevent serial re-entry drag.`;
      await supabase.from("trade_opportunities").update({ 
        status: "REJECTED", 
        ai_summary: (signal.ai_summary || "") + "\n\n[Execution Desk] " + rejectReason, 
        ai_risks: rejectReason,
        closed_at: new Date().toISOString()
      }).eq("id", signal.id);
      console.log(`[Execution Desk] ${rejectReason}`);
      return new Response(JSON.stringify({ success: true, message: rejectReason }), { status: 200 });
    }

    // --- VELOCITY / FLASH-FILL LOCKOUT GUARD ---
    const { data: velocityLockout } = await supabase
      .from("market_context")
      .select("id, expires_at")
      .in("symbol", [signal.symbol, "GLOBAL"])
      .eq("macro_bias", "VELOCITY_LOCKOUT")
      .gt("expires_at", new Date().toISOString())
      .limit(1);

    if (velocityLockout && velocityLockout.length > 0) {
      const rejectReason = `Rejected by Execution Desk: Active VELOCITY_LOCKOUT circuit breaker engaged until ${velocityLockout[0].expires_at}. Rapid execution cascade detected.`;
      await supabase.from("trade_opportunities").update({
        status: "REJECTED",
        ai_summary: (signal.ai_summary || "") + "\n\n[Execution Desk] " + rejectReason,
        ai_risks: rejectReason,
        closed_at: new Date().toISOString(),
      }).eq("id", signal.id);
      console.log(`[Execution Desk] ${rejectReason}`);
      return new Response(JSON.stringify({ success: true, message: rejectReason }), { status: 200 });
    }

    // --- ADAPTIVE LIMIT ORDER INVERSION GUARD (Preventing Code:10016 / Code:10044) ---
    const recentBars = await fetchRecentBars(supabase, signal.symbol, 1);
    const currentPrice = recentBars.length > 0 ? recentBars[recentBars.length - 1].c : (defaultEntryPrice || 0);

    let actionType = "ORDER_TYPE_BUY";
    const aiOrderType = (signal.entry_plan_json?.order_type || "Market").toUpperCase();
    if (aiOrderType.includes("BUY LIMIT")) {
      if (currentPrice > 0 && defaultEntryPrice && defaultEntryPrice >= currentPrice) {
        console.warn(`[Limit Inversion Guard] BUY LIMIT entry price (${defaultEntryPrice}) >= market price (${currentPrice}). Auto-converting to BUY MARKET.`);
        actionType = "ORDER_TYPE_BUY";
      } else {
        actionType = "ORDER_TYPE_BUY_LIMIT";
      }
    } else if (aiOrderType.includes("SELL LIMIT")) {
      if (currentPrice > 0 && defaultEntryPrice && defaultEntryPrice <= currentPrice) {
        console.warn(`[Limit Inversion Guard] SELL LIMIT entry price (${defaultEntryPrice}) <= market price (${currentPrice}). Auto-converting to SELL MARKET.`);
        actionType = "ORDER_TYPE_SELL";
      } else {
        actionType = "ORDER_TYPE_SELL_LIMIT";
      }
    } else if (aiOrderType.includes("BUY STOP")) {
      actionType = "ORDER_TYPE_BUY_STOP";
    } else if (aiOrderType.includes("SELL STOP")) {
      actionType = "ORDER_TYPE_SELL_STOP";
    } else if (isLongSignal) {
      actionType = "ORDER_TYPE_BUY";
    } else {
      actionType = "ORDER_TYPE_SELL";
    }

    const isMarketOrder = actionType === "ORDER_TYPE_BUY" || actionType === "ORDER_TYPE_SELL";

    // --- PORTFOLIO MANAGER: Dynamic Risk Sizing (Confluence Check) ---
    let confluenceMultiplier = 1.0;
    let pmReason = "Standard Allocation";

    if (!isManual) {
      // Query recent signals for this symbol in the last 4 hours (tight confluence window)
      const fourHoursAgo = new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString();
      const { data: recentSignals } = await supabase
        .from("trade_opportunities")
        .select("id, side, ai_summary, status, source")
        .eq("symbol", signal.symbol)
        .gte("created_at", fourHoursAgo)
        .neq("id", signal.id);

      if (recentSignals && recentSignals.length > 0) {
        let alignedCount = 0;
        let opposingCount = 0;

        for (const rs of recentSignals) {
          if (rs.status === "REJECTED" || rs.status === "INVALID") continue;
          
          if (tryNormalizeSide(rs.side) === signal.side) {
             alignedCount++;
          } else {
             opposingCount++;
          }
        }

        if (alignedCount > 0 && opposingCount === 0) {
          confluenceMultiplier = 1.25; // Sane institutional cap: max 1.25x for conviction play (never 3x!)
          pmReason = "Portfolio Manager: 1.25x Risk Multiplier (Multi-Agent Confluence Detected within 4H)";
        } else if (opposingCount > 0 && opposingCount >= alignedCount) {
          confluenceMultiplier = 0.5;
          pmReason = "Portfolio Manager: 0.5x Risk Multiplier (Counter-Trend Scalp / Opposing Confluence)";
        }
      }

      // --- DUPLICATE ASSET LOCK ---
      // Prevents stacking multiple trades for the exact same asset if one is already open or pending.
      const { data: existingOpenTrades } = await supabase
        .from("user_trades")
        .select("id")
        .eq("symbol", signal.symbol)
        .neq("opportunity_id", signal.id)
        .in("status", ["OPEN", "VPS_PENDING", "VPS_PROCESSING"]);
      
      if (existingOpenTrades && existingOpenTrades.length > 0) {
        const rejectReason = `Rejected by Execution Desk: Duplicate lock. An open or pending position already exists for ${signal.symbol}.`;
        await supabase.from("trade_opportunities").update({ status: "REJECTED", ai_summary: signal.ai_summary + "\n\n[Execution Desk] " + rejectReason, ai_risks: rejectReason }).eq("id", signal.id);
        console.log(`[Execution Desk] Rejected ${signal.symbol} due to existing open trade (Duplicate Lock).`);
        return new Response(JSON.stringify({ success: true, message: "Rejected due to duplicate lock" }), { status: 200 });
      }

      // --- MACRO FACTOR / USD CURRENCY BASKET BUDGETING (CTA Industry Standard) ---
      const USD_BASKET_WEIGHTS: Record<string, number> = {
        EURUSD: -1, GBPUSD: -1, AUDUSD: -1, NZDUSD: -1,
        XAUUSD: -1, XAGUSD: -1, BTCUSD: -1,
        USDJPY: 1, USDCHF: 1, USDCAD: 1
      };

      const candUsdWeight = USD_BASKET_WEIGHTS[signal.symbol];
      if (candUsdWeight !== undefined) {
        const { data: allActiveTrades } = await supabase
          .from("user_trades")
          .select("symbol, side, risk_amount, opportunity_id")
          .in("status", ["OPEN", "PENDING", "VPS_PENDING", "VPS_PROCESSING"]);

        // Group risk by opportunity_id to avoid double counting split legs
        const oppRisks: Record<string, { symbol: string, side: string, risk: number }> = {};
        for (const ot of (allActiveTrades || [])) {
          const key = ot.opportunity_id || ot.symbol;
          if (!oppRisks[key]) {
            oppRisks[key] = { symbol: ot.symbol, side: ot.side, risk: 0 };
          }
          oppRisks[key].risk += Number(ot.risk_amount || 0);
        }

        let netUsdDeltaRisk = 0;
        for (const item of Object.values(oppRisks)) {
          const weight = USD_BASKET_WEIGHTS[item.symbol];
          if (weight !== undefined) {
            const isLong = item.side === "LONG" || item.side === "BUY";
            const dir = isLong ? 1 : -1;
            const usdDir = dir * weight; // +1 = Long USD, -1 = Short USD
            netUsdDeltaRisk += usdDir * item.risk;
          }
        }

        const candIsLong = isLongSignal;
        const candDir = candIsLong ? 1 : -1;
        const candUsdDir = candDir * candUsdWeight; // +1 = Long USD, -1 = Short USD

        // Master capital and max USD budget (2.0% of capital, e.g. $20.42 on $1021)
        const { data: masterRec } = await supabase
          .from("user_risk_settings")
          .select("portfolio_capital")
          .eq("is_master_account", true)
          .maybeSingle();

        const masterCapital = Number(masterRec?.portfolio_capital || 1000.0);
        const maxUsdRiskBudget = masterCapital * 0.020;

        // If proposed trade pushes in the same direction as saturated exposure:
        if (candUsdDir * netUsdDeltaRisk > 0 && Math.abs(netUsdDeltaRisk) >= maxUsdRiskBudget) {
          const dirText = netUsdDeltaRisk > 0 ? "LONG USD" : "SHORT USD";
          const rejectReason = `Rejected by Execution Desk: Correlated USD Factor Risk Saturated. Portfolio already has ${dirText} net exposure of $${Math.abs(netUsdDeltaRisk).toFixed(2)} (Cap: $${maxUsdRiskBudget.toFixed(2)} / 2.0%). Additional correlated USD risk is blocked.`;
          await supabase.from("trade_opportunities").update({ 
            status: "REJECTED", 
            ai_summary: (signal.ai_summary || "") + "\n\n[Execution Desk] " + rejectReason, 
            ai_risks: rejectReason,
            closed_at: new Date().toISOString()
          }).eq("id", signal.id);
          console.log(`[Execution Desk] ${rejectReason}`);
          return new Response(JSON.stringify({ success: true, message: rejectReason }), { status: 200 });
        }
      }

      // --- DYNAMIC CORRELATION LIMITS ---
      const correlationGroups = [
        ["XAUUSD", "XAGUSD"],
        ["US30", "NAS100", "SPX500", "GER30", "JP225"],
        ["EURUSD", "GBPUSD"],
        ["AUDUSD", "NZDUSD"],
        ["UKOIL", "USOIL"],
        ["AAPL", "TSLA", "NVDA", "AMZN", "MSFT", "META", "GOOGL"]
      ];
      
      const group = correlationGroups.find(g => g.includes(signal.symbol));
      if (group) {
        const otherSymbolsInGroup = group.filter(s => s !== signal.symbol);
        
        const { data: openCorrelatedTrades } = await supabase
          .from("user_trades")
          .select("side, symbol")
          .in("symbol", otherSymbolsInGroup)
          .in("status", ["OPEN", "VPS_PENDING", "VPS_PROCESSING"]);

        if (openCorrelatedTrades && openCorrelatedTrades.length > 0) {
           let sameDirectionCount = 0;
           let oppositeDirectionCount = 0;
           
           for (const trade of openCorrelatedTrades) {
             if (tryNormalizeSide(trade.side) === signal.side) sameDirectionCount++;
             else oppositeDirectionCount++;
           }
           
           if (oppositeDirectionCount > 0) {
              const rejectReason = `Rejected by Execution Desk: Contradictory signal against open highly correlated asset (${openCorrelatedTrades.map((t: any) => t.symbol).join(', ')}).`;
              await supabase.from("trade_opportunities").update({ status: "REJECTED", ai_summary: signal.ai_summary + "\n\n[Execution Desk] " + rejectReason, ai_risks: rejectReason }).eq("id", signal.id);
              console.log(`[Execution Desk] Rejected ${signal.symbol} due to contradictory open correlated position.`);
              return new Response(JSON.stringify({ success: true, message: "Rejected due to correlation contradiction" }), { status: 200 });
           }
           
           if (sameDirectionCount > 0) {
              // Index Stacking Shield: Do not stack duplicate unhedged index positions (e.g. NAS100 + SPX500)
              const isIndexGroup = group.includes("US30") && group.includes("NAS100");
              if (isIndexGroup) {
                 const rejectReason = `Rejected by Execution Desk: Index Stacking Shield Active. Open position in correlated index (${openCorrelatedTrades[0].symbol}) is active. Concurrent unhedged index stacking is blocked.`;
                 await supabase.from("trade_opportunities").update({ status: "REJECTED", ai_summary: signal.ai_summary + "\n\n[Execution Desk] " + rejectReason, ai_risks: rejectReason }).eq("id", signal.id);
                 console.log(`[Execution Desk] Rejected ${signal.symbol} due to Index Stacking Shield.`);
                 return new Response(JSON.stringify({ success: true, message: "Rejected due to index stacking" }), { status: 200 });
              }

              confluenceMultiplier *= 0.5;
              pmReason += `\n[Execution Desk] 0.5x Risk Modifier Applied: Heavy Correlation Detected with OPEN position.`;
           }
        }
      }
      // --- END DYNAMIC CORRELATION LIMITS ---

    }  
      const updatedSummary = `${signal.ai_summary || ""} \n\n[Execution Desk] ${pmReason}`;
      await supabase.from("trade_opportunities").update({ ai_summary: updatedSummary }).eq("id", signal.id);
      signal.ai_summary = updatedSummary; 
    // --- END PORTFOLIO MANAGER ---

    // --- PRE-TRADE INSOLVENCY CHECK ---
    const { data: treasuryData } = await supabase.from("system_settings").select("value").eq("key", "treasury_status").single();
    if (treasuryData && treasuryData.value) {
       const status = treasuryData.value as any;
       if (status.is_solvent === false || status.solvency_ratio < 1.0) {
          const rejectReason = `[Execution Desk] REJECTED: Treasury Insolvency Lockout. Broker margin is insufficient to cover aggregate user wallets (Ratio: ${status.solvency_ratio}).`;
          await supabase.from("trade_opportunities").update({ status: "REJECTED", ai_summary: signal.ai_summary + "\n\n" + rejectReason, ai_risks: rejectReason }).eq("id", signal.id);
          console.log(`[Execution Desk] Rejected ${signal.symbol} due to Treasury Insolvency Lockout.`);
          return new Response(JSON.stringify({ success: true, message: "Rejected due to insolvency" }), { status: 200 });
       }
    }

    // Build user allocations
    const userAllocations = [];
    let totalMasterVolume = 0;

    // --- DYNAMIC VOLUME STEP ---
    const minVolumes: Record<string, number> = {
      US30: 0.01, NAS100: 0.01, SPX500: 0.01, GER30: 0.01, JP225: 0.01,
      BTCUSD: 0.01, ETHUSD: 0.01, UKOIL: 0.01, USOIL: 0.01, XAUUSD: 0.01, XAGUSD: 0.01
    };
    const volumeStep = minVolumes[signal.symbol] || 0.01;

    // --- FOMC WINDOW SIZE MULTIPLIER (1.5x) ---
    // agent-day and agent-swing set this flag when a Fed/central bank event
    // is active (±90 min pre-event or 6h post-event). We increase position
    // sizing to capitalise on macro-driven volatility expansion.
    // All downstream safety caps (MAX_LOT_CAP, drawdown, blowout) still apply.
    let fomcSizeMultiplier = 1.0;
    try {
      const { data: fomcFlag } = await supabase
        .from("system_settings")
        .select("value")
        .eq("key", "fomc_window_active")
        .single();
      if (fomcFlag?.value === true) {
        fomcSizeMultiplier = 1.5;
        console.log(`[FOMC] fomc_window_active = true. Applying 1.5x size multiplier.`);
      }
    } catch (_) { /* non-critical — default to 1.0 */ }

    let blockedByRiskManager = false;

    // --- PROBABILITY & KELLY CALIBRATION SIZING ---
    let probabilityModifier = 1.0;
    let allowRunnerLeg = true;
    let probNote = "";

    try {
      const { data: auditEntries } = await supabase
        .from("audit_log")
        .select("payload_json")
        .eq("entity_id", signal.id)
        .order("created_at", { ascending: false })
        .limit(1);

      const calProb = auditEntries?.[0]?.payload_json?.calibrated_probability;
      if (typeof calProb === "number") {
        if (calProb < 45) {
          probabilityModifier = 0.5;
          allowRunnerLeg = false; // Disable secondary runner leg to prevent compounding drawdown
          probNote = `Kelly Sizing: 0.5x risk modifier applied (Calibrated P(win) ${calProb}% < 45%). RUNNER leg disabled.`;
          console.log(`[PAMM Router] [${signal.symbol}] ${probNote}`);
        } else if (calProb < 50) {
          probabilityModifier = 0.75;
          probNote = `Kelly Sizing: 0.75x risk modifier applied (Calibrated P(win) ${calProb}% < 50%).`;
          console.log(`[PAMM Router] [${signal.symbol}] ${probNote}`);
        }
      }
    } catch (probErr: any) {
      console.warn(`[PAMM Router] Failed to check calibrated probability:`, probErr.message);
    }

    // Live conversion quotes for non-USD-quoted instruments (JPY crosses / JP225, GER30, EURGBP).
    // Missing quotes fall back to conservative rates inside pointValueUsdPerLot (over-estimates risk).
    const conversionRates: ConversionRates = {};
    for (const pair of ["USDJPY", "EURUSD", "GBPUSD"] as const) {
      try {
        const { data: snap } = await supabase
          .from("market_data_pti")
          .select("c")
          .eq("symbol", pair)
          .order("ts", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (snap && Number(snap.c) > 0) conversionRates[pair] = Number(snap.c);
      } catch (_) { /* fall back to conservative rate */ }
    }

    // === FINAL STOP-LOSS VALIDATION (after all execution-guard adjustments) ===
    for (const scaledEntry of scaledEntries) {
      const slCheck = validateStopLoss(signal.side, scaledEntry.price, stopLoss);
      if (!slCheck.valid) {
        return await rejectSignal(`Rejected: stop-loss invalid after execution guards (${slCheck.reason}). No order sent.`);
      }
    }

    // Instrument math: unknown symbols (no contract size / USD conversion) are rejected, never guessed.
    const pointValueFor = (price: number) => pointValueUsdPerLot(signal.symbol, price, conversionRates);
    const pvProbe = pointValueFor(defaultEntryPrice);
    if (!pvProbe) {
      return await rejectSignal(`Rejected: unknown instrument ${signal.symbol} (no contract size / USD point value). Refusing to size on a guess.`);
    }
    if (pvProbe.usedFallbackRate) {
      console.warn(`[PAMM Router] ${signal.symbol}: live conversion quote unavailable; sizing with conservative fallback rate (smaller size).`);
    }

    for (const scaledEntry of scaledEntries) {
      const entryPrice = scaledEntry.price;
      const entryWeight = scaledEntry.weight || 1.0;
      const entryIndex = scaledEntries.indexOf(scaledEntry);
      const pointsAtRisk = Math.abs(entryPrice - stopLoss);

      const pv = pointValueFor(entryPrice);
      if (!pv || !(pointsAtRisk > 0)) {
        return await rejectSignal(`Rejected: cannot compute risk for ${signal.symbol} entry ${entryPrice} / stop ${stopLoss}.`);
      }
      const pointValueUsd = pv.pointValueUsd;

      for (const user of users) {
        if (isManual && payload.user_id && payload.user_id !== user.user_id) continue;

        let tierRiskModifier = 1.0;
        if (signalTier === "B-Tier") tierRiskModifier = 0.5;



        // --- ALL-TIME DRAWDOWN BREAKER & TIERED RECOVERY MODE ---
        let drawdownModifier = 1.0;
        let isRecoveryMode = false;
        const hwm = Number(user.high_water_mark_equity) || Number(user.portfolio_capital);
        const maxDrawdownPct = Number(user.max_drawdown_pct) || 0.10;
        const hardDrawdownStopPct = maxDrawdownPct * 1.5; // e.g. 15% hard stop
        
        let effectiveHwm = hwm;
        let effectiveRiskPct = Number(user.risk_per_trade_pct);
        
        // Global House Money Logic
        if (phmSettings.active && phmSettings.floor_capital > 0) {
            if (Number(user.portfolio_capital) > Number(phmSettings.floor_capital)) {
                effectiveRiskPct = Number(phmSettings.risk_pct) || effectiveRiskPct;
                console.log(`[PHM Active] User ${user.user_id} is playing with House Money! Risk escalated to ${effectiveRiskPct * 100}%`);
            }
            // Override HWM to force a soft-landing at the PHM Floor
            effectiveHwm = Math.max(hwm, Number(phmSettings.floor_capital));
        }

        const userCapital = Number(user.portfolio_capital);
        const currentDrawdownPct = effectiveHwm > 0 ? (effectiveHwm - userCapital) / effectiveHwm : 0;

        if (!isManual && userCapital < effectiveHwm * (1 - maxDrawdownPct)) {
           // Account has breached standard drawdown threshold. Check if eligible for Tiered Recovery Mode.
           const isHighConvictionTier = signalTier === "S-Tier" || signalTier === "A-Tier" || (signal.confidence || 0) >= 80;
           const isWithinRecoveryBuffer = userCapital >= effectiveHwm * (1 - hardDrawdownStopPct);

           if (isHighConvictionTier && isWithinRecoveryBuffer) {
              isRecoveryMode = true;
              drawdownModifier = signalTier === "S-Tier" ? 0.50 : 0.35;
              console.log(`[Drawdown Recovery Mode] User ${user.user_id} in ${(currentDrawdownPct * 100).toFixed(1)}% drawdown. High-conviction ${signalTier || 'A-Tier'} trade permitted at ${(drawdownModifier * 100).toFixed(0)}% recovery scale.`);
           } else {
              console.log(`[Drawdown Breaker] User ${user.user_id} breached ${(currentDrawdownPct * 100).toFixed(1)}% drawdown (HWM: $${effectiveHwm})! Blocking execution for ${signalTier || 'trade'}.`);
              continue; // Skips allocating volume to this user
           }
        }

        // --- DAILY DRAWDOWN BREAKER (PROP FIRM RULE) ---
        if (!isManual && user.daily_starting_equity != null) {
            const dailyStart = Number(user.daily_starting_equity);
            const maxDailyLoss = Number(user.max_daily_drawdown_pct) || 0.05;
            if (Number(user.portfolio_capital) < dailyStart * (1 - maxDailyLoss)) {
               console.log(`[Drawdown Breaker] User ${user.user_id} breached ${maxDailyLoss*100}% DAILY drawdown limit! Blocking new execution until 5PM reset.`);
               continue; // Skips allocating volume to this user
            }
        }
        
        const riskPerTrade = Number(user.portfolio_capital) * effectiveRiskPct * entryWeight * tierRiskModifier * confluenceMultiplier * drawdownModifier * fomcSizeMultiplier * probabilityModifier;
        let volume = riskPerTrade / (pointsAtRisk * pointValueUsd);
        if (!Number.isFinite(volume) || volume <= 0) {
          console.warn(`[Risk Manager] Skipping user ${user.user_id}: non-finite/zero risk sizing (riskPerTrade=${riskPerTrade}).`);
          continue;
        }
        
        // --- ASSET-CLASS HARD VOLUME CAPS (Commodity Multiplier & Volatility Governors) ---
        const assetLotCaps: Record<string, number> = {
          UKOIL: 0.01,
          USOIL: 0.01,
          XAUUSD: 0.01,
          XAGUSD: 0.01,
          EURUSD: 0.10,
          GBPUSD: 0.10,
          USDJPY: 0.10,
          AUDUSD: 0.10,
          NZDUSD: 0.10,
          USDCAD: 0.10,
          USDCHF: 0.10,
          EURJPY: 0.10,
          GBPJPY: 0.10,
          CADJPY: 0.10,
          AUDJPY: 0.10,
          EURGBP: 0.10,
          US30: 0.02,
          NAS100: 0.02,
          SPX500: 0.02,
          GER30: 0.02,
          JP225: 0.02,
          BTCUSD: 0.02,
          ETHUSD: 0.02,
          AAPL: 0.02,
          MSFT: 0.02,
          NVDA: 0.02,
          AMZN: 0.02,
          TSLA: 0.02,
          META: 0.02,
          GOOGL: 0.02,
        };
        const maxAssetCap = assetLotCaps[signal.symbol] || 0.20;
        const userMaxCap = Number(user.max_volume_per_trade) || maxAssetCap;
        let hardLotCeiling = Math.min(maxAssetCap, userMaxCap);

        // Knight Capital Risk Governor: On balances < $2,500, hard clamp all equity indices to 0.02 lots max
        if (["US30", "NAS100", "SPX500", "GER30", "JP225"].includes(signal.symbol) && userCapital < 2500) {
          hardLotCeiling = Math.min(hardLotCeiling, 0.02);
        }

        volume = Math.min(hardLotCeiling, volume);
        volume = Math.max(volumeStep, roundLots(volume, volumeStep, "floor"));
        
        let effectivePointsAtRisk = pointsAtRisk;
        let riskAmount = effectivePointsAtRisk * volume * pointValueUsd;
        
        // --- PRE-FLIGHT DOLLAR RISK HARD CAP (VAN THARP 3.0% FIXED FRACTIONAL BUDGET) ---
        // Prevents high-point-value instruments (Gold, Oil) from risking more than 3% of capital on wide stops.
        const maxPermissibleRisk = Number(user.portfolio_capital) * 0.03;
        
        if (!isRiskWithinCap(riskAmount, maxPermissibleRisk)) {
          // 1. Try reducing volume down to safe lot size
          if (volume > volumeStep) {
            const safeVolume = roundLots(maxPermissibleRisk / (effectivePointsAtRisk * pointValueUsd), volumeStep, "floor");
            if (safeVolume >= volumeStep) {
              console.log(`[Risk Manager] Clamping ${signal.symbol} volume (${volume} → ${safeVolume}) to satisfy 3.0% dollar risk cap ($${maxPermissibleRisk.toFixed(2)}).`);
              volume = safeVolume;
              riskAmount = effectivePointsAtRisk * volume * pointValueUsd;
            }
          }

          // 2. If at minimum 0.01 lot the dollar risk STILL exceeds 3% (e.g. Silver/Gold wide stop), fine-tune limit entry if within allowable compression factor (S-Tier/A-Tier) or block cleanly
          if (!isRiskWithinCap(riskAmount, maxPermissibleRisk)) {
            const isLimitOrder = aiOrderType.includes("LIMIT");
            const isHighConfidence = (signal.confidence || 0) >= 80;
            const maxPointsAtRisk = maxPermissibleRisk / (volumeStep * pointValueUsd);
            const allowableCompressionFactor = signal.symbol === "XAGUSD" ? 4.50 : (signal.confidence || 0) >= 90 ? 2.50 : 1.75;
            
            if (isLimitOrder && isHighConfidence && Number.isFinite(maxPointsAtRisk) && maxPointsAtRisk > 0 && pointsAtRisk <= maxPointsAtRisk * allowableCompressionFactor) {
              const isLong = isLongSignal;
              const optimizedEntryPrice = isLong
                ? Number((stopLoss + maxPointsAtRisk).toFixed(5))
                : Number((stopLoss - maxPointsAtRisk).toFixed(5));

              console.log(`[Smart Order Sizing] Fine-Tuning ${signal.symbol} Limit Entry: Refined entry closer to SL ($${entryPrice} → $${optimizedEntryPrice}) to satisfy 3% cap ($${maxPermissibleRisk.toFixed(2)}). Compression ratio: ${(pointsAtRisk / maxPointsAtRisk).toFixed(2)}x.`);
              
              scaledEntry.price = optimizedEntryPrice;
              defaultEntryPrice = optimizedEntryPrice;
              effectivePointsAtRisk = maxPointsAtRisk;
              riskAmount = effectivePointsAtRisk * volumeStep * pointValueUsd;
              volume = volumeStep;
              
              // Backfill the optimized entry price into signal record and database for tracking
              if (signal.entry_plan_json) {
                signal.entry_plan_json.price = optimizedEntryPrice;
                await supabase.from("trade_opportunities").update({
                  entry_plan_json: signal.entry_plan_json,
                }).eq("id", signal.id);
              }
            } else {
              console.log(`[Risk Manager] Blocking User ${user.user_id}: ${signal.symbol} risk ($${riskAmount.toFixed(2)}) exceeds 3.0% maximum risk budget ($${maxPermissibleRisk.toFixed(2)}) at 0.01 lot minimum.`);
              blockedByRiskManager = true;
              continue;
            }
          }
        }

        // Final NaN/Infinity guard (tiny tolerance for the exact-cap limit-compression path above).
        if (!isRiskWithinCap(riskAmount, maxPermissibleRisk + 1e-6)) {
          console.log(`[Risk Manager] Blocking User ${user.user_id}: ${signal.symbol} risk (${riskAmount}) not within cap (${maxPermissibleRisk}).`);
          blockedByRiskManager = true;
          continue;
        }

        // Only send to Master Broker if auto-execution is on for the user and they aren't paper trading, OR if manual operator execution
        if ((user.auto_trade_enabled && user.is_live_execution_enabled) || isManual) {
          totalMasterVolume += volume;
        }

        userAllocations.push({
          user_id: user.user_id,
          volume,
          risk_amount: riskAmount,
          is_recovery_mode: isRecoveryMode,
          entry_index: entryIndex,
        });
      }
    }

    if (totalMasterVolume <= 0) {
      if (isManual && users && users.length > 0) {
        // Operator manual execution guarantee: assign minimum volume step to the requested (master) user
        const targetUser = payload.user_id ? users.find((u: any) => u.user_id === payload.user_id) : users[0];
        if (!targetUser) {
          return await rejectSignal(`Rejected: manual execution target user ${payload.user_id} is not a funded PAMM user.`);
        }
        const manualVol = minVolumes[signal.symbol] || 0.01;
        const ptsAtRisk = Math.abs(defaultEntryPrice - stopLoss);
        const manualPv = pointValueFor(defaultEntryPrice);
        const manualRisk = manualPv ? ptsAtRisk * manualVol * manualPv.pointValueUsd : NaN;
        if (!Number.isFinite(manualRisk) || manualRisk <= 0) {
          return await rejectSignal(`Rejected: cannot compute manual-execution risk for ${signal.symbol}.`);
        }
        totalMasterVolume = manualVol;
        userAllocations.push({
          user_id: targetUser.user_id,
          volume: manualVol,
          risk_amount: manualRisk,
          is_recovery_mode: true,
          entry_index: 0,
        });
        console.log(`[PAMM Router] Manual Execution Override: Allocated ${manualVol} lots for user ${targetUser.user_id}`);
      } else {
        console.log(`[PAMM Router] Skipping execution. Total Volume: ${totalMasterVolume}.`);
        let rejectReason = `Execution Skipped: No volume allocated (Circuit Breaker / Max Drawdown reached for all users).`;
        if (blockedByRiskManager) {
          rejectReason = `Execution Skipped: No volume allocated (10% Account Blowout Protection hard cap reached for users).`;
        }
        // Reconcile status to REJECTED so opportunity is not left hanging as orphaned APPROVED
        await supabase.from("trade_opportunities").update({
          status: "REJECTED",
          ai_summary: signal.ai_summary + "\n\n[Execution Desk] " + rejectReason,
          ai_risks: rejectReason,
          closed_at: new Date().toISOString(),
        }).eq("id", signal.id);
        return new Response(JSON.stringify({ ok: true, message: rejectReason }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
    }

    // --- VPS EXECUTION ROUTING ---
    const riskDistance = Math.abs(defaultEntryPrice - stopLoss);
    
    // Enforce strict 1.0R hardcoded cashout on TP1 for early profit taking
    const isLongForQuickExit = isLongSignal;
    const quickExitTP = isLongForQuickExit
      ? Number((defaultEntryPrice + (riskDistance * 1.0)).toFixed(5))
      : Number((defaultEntryPrice - (riskDistance * 1.0)).toFixed(5));

    // Inject quickExitTP into tp1 if not already set, so MT5 EA executes the cashout
    if (signal.take_profit_json) {
      const updatedTpJsonWithQuickExit = {
        ...signal.take_profit_json,
        tp1: signal.take_profit_json.tp1 || quickExitTP,
      };
      await supabase.from("trade_opportunities").update({ take_profit_json: updatedTpJsonWithQuickExit }).eq("id", signal.id);
      signal.take_profit_json = updatedTpJsonWithQuickExit;
    }

    // Dynamic Trailing Stop Fix: Clamp trailing distance to 1.5x initial risk if ATR is too wide
    const atrRaw = signal.stop_plan_json?.atr;
    let trailingDist = atrRaw ? Number((atrRaw * 2.0).toFixed(5)) : Number((riskDistance * 1.5).toFixed(5));
    if (trailingDist > riskDistance * 2.0) {
      trailingDist = Number((riskDistance * 1.5).toFixed(5));
    }

    // --- DISTRIBUTE VIRTUAL LEDGER ENTRIES TO USERS (QUEUED FOR VPS) ---
    // Row ids are derived from (opportunity, user, entry, leg): a redelivered/concurrent fan-out
    // collides on the primary key instead of creating a second set of trades.
    const insertErrors: string[] = [];
    const insertLeg = async (row: Record<string, unknown>) => {
      const { error: insertError } = await supabase.from("user_trades").insert(row);
      if (!insertError) {
        createdTradeCount++;
      } else if (insertError.code === "23505") {
        existingLegCount++;
        console.warn(`[PAMM Router] Duplicate leg ${row.id} for ${signal.symbol} ignored (already queued).`);
      } else {
        insertErrors.push(insertError.message);
        console.error(`[PAMM Router] Failed to queue leg for user ${row.user_id} on ${signal.symbol}:`, insertError.message);
      }
    };

    for (const alloc of userAllocations) {
        // Asymmetric Profit Banking (Global Best Practice): 70% to Leg A (Quick Exit / Swing), 30% to Leg B (Runner),
        // in whole volume steps with Leg A >= Leg B.
        const { legA: legAVolume, legB: legBVolume } = splitLegs(alloc.volume, volumeStep, allowRunnerLeg);
        if (legAVolume <= 0) continue;

        const legARisk = alloc.volume > 0 ? Number(((alloc.risk_amount * legAVolume) / alloc.volume).toFixed(2)) : alloc.risk_amount;
        const legBRisk = alloc.volume > 0 && legBVolume > 0 ? Number(((alloc.risk_amount * legBVolume) / alloc.volume).toFixed(2)) : 0;

        // Leg A (Quick Exit / Swing)
        await insertLeg({
          id: await deterministicUuid(signal.id, alloc.user_id, alloc.entry_index ?? 0, "A"),
          user_id: alloc.user_id,
          opportunity_id: signal.id,
          symbol: signal.symbol,
          side: signal.side,
          volume: legAVolume,
          risk_amount: legARisk,
          status: "VPS_PENDING",
          trade_type: (signal.source === "agent-swing" || signal.source_agent === "agent-swing" || ["4h", "1d"].includes(signal.timeframe?.toLowerCase())) ? "SWING" : "QUICK_EXIT",
        });
        
        // Leg B (Runner)
        // Note: Trailing stop logic for RUNNER will be managed by position manager once OPEN.
        if (allowRunnerLeg && legBVolume >= volumeStep) {
          await insertLeg({
            id: await deterministicUuid(signal.id, alloc.user_id, alloc.entry_index ?? 0, "B"),
            user_id: alloc.user_id,
            opportunity_id: signal.id,
            symbol: signal.symbol,
            side: signal.side,
            volume: legBVolume,
            risk_amount: legBRisk,
            status: "VPS_PENDING",
            trade_type: "RUNNER",
          });
        }
    }

    if (createdTradeCount === 0 && existingLegCount > 0) {
      return jsonResponse({ ok: true, message: "Already queued for this opportunity" });
    }
    if (createdTradeCount === 0) {
      // Nothing was queued (all inserts failed): do not leave the opportunity claimed as ACTIVE.
      throw new Error(`No user_trades could be queued for ${signal.symbol}${insertErrors.length ? `: ${insertErrors[0]}` : ""}`);
    }

    const summaryAddition = probNote ? `\n\n[Execution Desk] ${probNote}` : "";
    const partialNote = insertErrors.length > 0 ? `\n\n[Execution Desk] WARNING: ${insertErrors.length} leg(s) failed to queue.` : "";
    await supabase.from("trade_opportunities").update({
      status: "ACTIVE",
      ai_summary: signal.ai_summary + summaryAddition + partialNote + `\n\n[Execution Desk] Trade allocations generated and queued for VPS execution. Waiting for MT5 EA pickup...`
    }).eq("id", signal.id);

    return new Response(JSON.stringify({ ok: true, success: true, message: "Queued for VPS", legs_queued: createdTradeCount }), { status: 200, headers: { "Content-Type": "application/json" } });
  } catch (error: any) {
    console.error("[Agent Trade] Execution error:", error?.message || error);
    if (claimedSignalId && createdTradeCount === 0 && existingLegCount === 0 && supabase) {
      // Failed before any user_trades existed: release the claim and record why.
      try {
        const reason = `Execution error before any orders were queued: ${error?.message || String(error)}`;
        await supabase.from("trade_opportunities").update({
          status: claimRestoreStatus,
          ai_risks: reason,
          closed_at: claimRestoreStatus === "REJECTED" ? new Date().toISOString() : null,
        }).eq("id", claimedSignalId).eq("status", IN_PROGRESS_STATUS);
        await insertAuditLog(supabase, {
          actor_type: "SYSTEM",
          action: "EXECUTION_FAILED",
          entity_type: "research",
          entity_id: claimedSignalId,
          payload_json: { error: reason, restored_status: claimRestoreStatus },
        });
      } catch (restoreErr) {
        console.error("[Agent Trade] Failed to restore claimed opportunity status:", restoreErr);
      }
    }
    return new Response(JSON.stringify({ ok: false, error: error?.message || String(error) }), { status: 500, headers: { "Content-Type": "application/json" } });
  }
});
