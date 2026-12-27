import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "npm:@supabase/supabase-js@2.108.2";
import {
  closePosition,
  fetchBrokerSymbols,
  getPosition,
  modifyPosition,
  isVpsActive,
  newTradeStatus,
  parseExecutionProvider,
  placeOrder,
  placeRawOrder,
  decimalsFor,
  resolveBrokerSymbol,
  type MetaApiConfig,
  type OrderInput, cancelPendingOrder } from "../../../packages/execution/metaapi-orders.ts";
import {
  brokerProfit,
  readBrokerList,
  readBrokerPosition,
  readBrokerAccount,
  reverseSyncGate,
  weekendDefenseDecision,
  type PositionRead,
} from "../../../packages/execution/broker-reads.ts";
import {
  ACTIVE_TRADE_STATUSES,
  cappedRiskPct,
  dailyLossDecision,
  executionRewardRisk,
  invalidRiskSettings,
  manualClaimDecision,
  maxTradeRiskUsd,
  openRiskCheck,
  pointValueUsd,
  riskBasisStop,
  sizePosition,
  sizingCapital,
  sumOpenRisk,
} from "../../../packages/risk/execution-guards.ts";
import { agentEquity, manualFloatingPnl } from "../../../packages/risk/drawdown-baseline.ts";
import { ownerCancelTarget, ownerClientId, ownerOrderBody, ownerRiskPct, validateOwnerOrder } from "../../../packages/risk/owner-order.ts";
import { safeEqual } from "../../../packages/core/auth.ts";
import { sendTelegramMessage } from "../../../packages/core/telegram.ts";
import { insertAuditLogSafe, type AuditEntry } from "../../../packages/core/audit.ts";
import { parseTreasuryStatus, treasuryAllowsTrading } from "../../../packages/core/treasury.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const TG_TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
const TG_CHAT = Deno.env.get("TELEGRAM_CHAT_ID") ?? "";

const META_API_TOKEN = Deno.env.get("META_API_TOKEN");
const META_API_ACCOUNT_ID = Deno.env.get("META_API_ACCOUNT_ID");
const META_API_BASE_URL = Deno.env.get("META_API_BASE_URL") || "https://mt-client-api-v1.london.agiliumtrade.ai";

// Where live orders go: "metaapi" (default) or "vps". See packages/execution/metaapi-orders.ts.
const EXECUTION_PROVIDER = parseExecutionProvider(Deno.env.get("EXECUTION_PROVIDER"));

function metaApiConfig(): MetaApiConfig {
  if (!META_API_TOKEN || !META_API_ACCOUNT_ID) throw new Error("META_API_TOKEN or META_API_ACCOUNT_ID is not set");
  return { token: META_API_TOKEN, accountId: META_API_ACCOUNT_ID, baseUrl: META_API_BASE_URL };
}

interface WebhookPayload {
  type?: "INSERT" | "UPDATE";
  table?: "trade_opportunities";
  record?: any;
  old_record?: any;
  action?: "MANUAL_EXECUTION" | "OWNER_ORDER" | "OWNER_CANCEL" | "RUNNER_HANDOFF" | "MANAGE_POSITIONS" | "WEEKEND_DEFENSE" | "AUTO_EJECT" | "MODIFY_ORDER" | "EXECUTE_PENDING" | "PROCESS_RETRIES";
  user_id?: string;
  opportunity_id?: string;
  order?: any;
}

// Never throws: agent-trade keeps going when an audit write fails.
function insertAuditLog(supabase: any, entry: AuditEntry) {
  return insertAuditLogSafe(supabase, entry, "[Audit Log]");
}

/**
 * Skip the trade but keep the signal: no account could take it. The signal stays APPROVED (it is
 * still published and scored); execution_skip_reason records why the owner's account did not trade it.
 */
async function skipExecution(supabase: any, signal: any, reason: string, blocks: string[]) {
  const detail = blocks.length ? `${reason} ${blocks.slice(0, 3).join("; ")}` : reason;
  console.log(`[Execution Desk] SKIPPED (signal kept): ${signal.symbol} ${signal.side}: ${detail}`);
  const { error } = await supabase.from("trade_opportunities")
    .update({ execution_skip_reason: detail.slice(0, 500) })
    .eq("id", signal.id);
  if (error) console.error(`[Execution Desk] Could not record the skip on ${signal.id}: ${error.message}`);
  await insertAuditLog(supabase, {
    actor_type: "SYSTEM",
    action: "EXECUTION_SKIPPED_NO_VOLUME",
    entity_type: "trade_opportunity",
    entity_id: signal.id,
    payload_json: { symbol: signal.symbol, side: signal.side, reason, signal_kept: true, blocks: blocks.slice(0, 20) },
  });
  return new Response(JSON.stringify({ success: false, skipped: true, message: `Trade skipped, signal kept: ${detail}` }), {
    status: 200, headers: { "Content-Type": "application/json" },
  });
}

/**
 * Refuse to execute a signal: mark it REJECTED with the reason and write an audit row.
 * Used by the fail-closed risk guards, so a refusal is always visible after the fact.
 */
async function rejectExecution(supabase: any, signal: any, action: string, reason: string, details: Record<string, unknown> = {}) {
  const msg = `[Execution Desk] REJECTED: ${reason}`;
  const { error } = await supabase.from("trade_opportunities").update({
    status: "REJECTED",
    ai_summary: `${signal.ai_summary || ""}\n\n${msg}`,
    ai_risks: msg,
    closed_at: new Date().toISOString(),
  }).eq("id", signal.id);
  if (error) console.error(`[Execution Desk] Could not mark ${signal.id} REJECTED: ${error.message}`);
  await insertAuditLog(supabase, {
    actor_type: "SYSTEM",
    action,
    entity_type: "trade_opportunity",
    entity_id: signal.id,
    payload_json: { symbol: signal.symbol, side: signal.side, reason, ...details },
  });
  console.warn(`[Execution Desk] ${signal.symbol}: ${msg}`);
  return new Response(JSON.stringify({ success: true, message: msg }), { status: 200, headers: { "Content-Type": "application/json" } });
}

async function isAutoTradingEnabled(supabase: any): Promise<boolean> {
  try {
    const { data, error } = await supabase
      .from("system_settings")
      .select("value")
      .eq("key", "auto_trading_enabled")
      .single();
    // Fail closed: a missing row or a query error means new entries stay paused.
    if (error || !data) {
      console.warn("[Agent Guard] auto_trading_enabled unreadable; treating as disabled.", error?.message);
      return false;
    }
    return data.value === true || data.value === "true";
  } catch {
    return false;
  }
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
  const res = await sendTelegramMessage({ token: TG_TOKEN, chatId: TG_CHAT, text: htmlText, parseMode: "HTML", disablePreview: true });
  if (res.error) console.error("[Agent Trade] Telegram dispatch failed:", res.error);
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
                const cancelRes = await fetch(`${META_API_BASE_URL}/users/current/accounts/${META_API_ACCOUNT_ID}/trade`, {
                  method: "POST",
                  headers: { "auth-token": META_API_TOKEN, "Content-Type": "application/json" },
                  body: JSON.stringify({ actionType: "ORDER_CANCEL", orderId: ordId })
                });
                if (!cancelRes.ok) throw new Error(`HTTP ${cancelRes.status}`);
                await supabase.from("user_trades")
                  .update({ status: "CLOSED", error_message: `Pre-News Shield: Cancelled ahead of ${event.title}` })
                  .eq("meta_api_order_id", ordId);
                pendingOrdersMap.delete(ordId);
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
                await fetch(`${META_API_BASE_URL}/users/current/accounts/${META_API_ACCOUNT_ID}/trade`, {
                  method: "POST",
                  headers: { "auth-token": META_API_TOKEN, "Content-Type": "application/json" },
                  body: JSON.stringify({ actionType: "POSITION_CLOSE_ID", positionId: orderId })
                });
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

/**
 * Send orders to the broker through MetaApi and record each result on its user_trades row.
 * Returns one boolean per order: true when the broker accepted it.
 */
async function sendToMetaApi(supabase: any, orders: OrderInput[]): Promise<boolean[]> {
  let cfg: MetaApiConfig;
  let symbols: string[];
  try {
    cfg = metaApiConfig();
    symbols = await fetchBrokerSymbols(cfg);
  } catch (e: any) {
    // Nothing was sent, so every row can safely be marked as failed.
    await supabase.from("user_trades").update({ status: "FAILED", error_message: e.message }).in("id", orders.map((o) => o.tradeId));
    await notifyTelegram(`🔴 <b>MetaApi unavailable:</b> ${orders.length} order(s) not sent. Check the MetaApi account and secrets.`);
    return orders.map(() => false);
  }

  const accepted: boolean[] = [];
  for (const order of orders) {
    const result = await placeOrder(cfg, order, symbols);
    const update = result.ok
      ? { status: "OPEN", meta_api_order_id: result.ticket, open_price: result.openPrice, error_message: null }
      : { status: "FAILED", error_message: result.error };
    const { error } = await supabase.from("user_trades").update(update).eq("id", order.tradeId);
    if (error) console.error(`[MetaApi] Could not record result for trade ${order.tradeId}: ${error.message}`, update);
    if (!result.ok) console.error(`[MetaApi] ${order.symbol} order failed: ${result.error}`);
    if (error || (!result.ok && result.unconfirmed)) {
      await notifyTelegram(`🚨 <b>CHECK BROKER:</b> the ${order.symbol} ${order.side} order (${order.volume} lots) may be open at the broker but is not tracked here.`);
    }
    accepted.push(result.ok);
  }
  return accepted;
}

/** Without a VPS, nothing else picks up positions that were queued for closing (VPS_CLOSE). */
async function closeQueuedPositions(supabase: any) {
  if (EXECUTION_PROVIDER !== "metaapi") return;
  const { data: queued } = await supabase
    .from("user_trades")
    .select("id, symbol, meta_api_order_id")
    .eq("status", "VPS_CLOSE")
    .not("meta_api_order_id", "is", null);
  for (const t of queued ?? []) {
    const { ok, error } = await closePosition(metaApiConfig(), t.meta_api_order_id);
    if (ok) await supabase.from("user_trades").update({ status: "CLOSED" }).eq("id", t.id);
    else console.error(`[MetaApi] Could not close queued ${t.symbol} position ${t.meta_api_order_id}: ${error}`);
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

      const entryPrice = opp.entry_plan_json.executed_price || opp.entry_plan_json.price || opp.entry_plan_json.entry_price || opp.entry_plan_json.limit_price;
      const orderType = (opp.entry_plan_json.order_type || "").toUpperCase();
      let triggered = false;

      if (orderType.includes("BUY LIMIT")) triggered = currentPrice <= entryPrice;
      else if (orderType.includes("SELL LIMIT")) triggered = currentPrice >= entryPrice;
      else if (orderType.includes("BUY STOP")) triggered = currentPrice >= entryPrice;
      else if (orderType.includes("SELL STOP")) triggered = currentPrice <= entryPrice;
      else triggered = true;

      const ageHours = (Date.now() - new Date(trade.created_at).getTime()) / (1000 * 60 * 60);
      if (ageHours > 12 && !triggered) {
        await supabase.from("user_trades").update({ status: "EXPIRED" }).eq("id", trade.id);
        continue;
      }

      if (triggered) {
        // Claim the row first so two overlapping runs can never send the same order twice.
        const { data: claimed } = await supabase
          .from("user_trades")
          .update({ status: "PROCESSING" })
          .eq("id", trade.id)
          .eq("status", "PENDING")
          .select("id");
        if (!claimed || claimed.length === 0) continue;

        if (trade.user_risk_settings?.is_live_execution_enabled) {
          if (isVpsActive(EXECUTION_PROVIDER, trade.user_risk_settings?.vps_last_heartbeat)) {
            await supabase.from("user_trades").update({ status: "VPS_PENDING" }).eq("id", trade.id);
            executedCount++;
          } else {
            const [opened] = await sendToMetaApi(supabase, [{
              tradeId: trade.id,
              symbol: trade.symbol,
              side: trade.side,
              volume: trade.volume,
              tradeType: trade.trade_type,
              // The trigger price was reached, so enter at market.
              entryPlan: { ...opp.entry_plan_json, price: entryPrice, order_type: "MARKET" },
              stopPlan: opp.stop_plan_json,
              takeProfit: opp.take_profit_json,
              syncTrailingStops: Boolean(trade.user_risk_settings?.sync_trailing_stops),
            }]);
            if (opened) executedCount++;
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

/**
 * OWNER_ORDER: one pending order for the owner on the master broker account. Limits are in
 * packages/risk/owner-order.ts (SL and TP required, at most 0.1 lots, loss at the stop at most
 * OWNER_MAX_RISK_PCT of broker equity, 3% by default and never above 5%, expiry within 24h). The
 * agents' open-risk cap still applies: their open legs plus this order stay within 6% of equity.
 * The order is not written to user_trades: it is the owner's trade, so the position manager leaves
 * it alone and the drawdown ledger counts it as manual. Every attempt is audited.
 */
async function handleOwnerOrder(supabase: any, payload: WebhookPayload): Promise<Response> {
  const reply = (status: number, body: Record<string, unknown>) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const audit = (action: string, payload_json: Record<string, unknown>) =>
    insertAuditLog(supabase, { actor_type: "USER", actor_id: payload.user_id, action, entity_type: "broker_order", payload_json });
  const refuse = async (reason: string, status = 400) => {
    await audit("OWNER_ORDER_REJECTED", { reason, request: payload.order ?? null });
    return reply(status, { ok: false, reason });
  };

  if (!payload.user_id) return await refuse("user_id is required");
  const { data: master, error: masterErr } = await supabase
    .from("user_risk_settings").select("user_id, is_master_account")
    .eq("user_id", payload.user_id).eq("is_master_account", true).maybeSingle();
  if (masterErr) return await refuse(`master account could not be read (${masterErr.message})`, 503);
  if (!master) return await refuse("only the master account owner can place owner orders", 403);

  const account = await readBrokerAccount(metaApiConfig());
  if (!account.ok) return await refuse(`broker equity could not be read (${account.reason})`, 503);

  // JPY-quoted symbols are valued in dollars through USDJPY. Use the latest stored bar if it is
  // under 6 hours old; otherwise pass null and validateOwnerOrder rejects the JPY order.
  let usdjpy: number | null = null;
  try {
    const { data: uj } = await supabase
      .from("market_data_pti").select("c, ts").eq("symbol", "USDJPY")
      .order("ts", { ascending: false }).limit(1).maybeSingle();
    const ageMs = uj ? Date.now() - new Date(uj.ts).getTime() : Infinity;
    if (uj && Number(uj.c) > 0 && ageMs < 6 * 3_600_000) usdjpy = Number(uj.c);
  } catch (_) { /* leave null */ }
  const verdict = validateOwnerOrder(payload.order ?? {}, account.equity, {
    maxRiskPct: ownerRiskPct(Deno.env.get("OWNER_MAX_RISK_PCT")),
    usdjpy,
  });
  if (!verdict.ok) return await refuse(verdict.reason);
  const order = verdict.order;

  const { data: legs, error: legsErr } = await supabase
    .from("user_trades").select("user_id, status, risk_amount").in("status", [...ACTIVE_TRADE_STATUSES]);
  if (legsErr || !legs) return await refuse(`open risk could not be read (${legsErr?.message ?? "no data"})`, 503);
  const openCap = openRiskCheck(sumOpenRisk(legs, { liveOnly: true }), order.riskUsd, account.equity);
  if (!openCap.ok) return await refuse(openCap.reason);

  let symbols: string[];
  try {
    symbols = await fetchBrokerSymbols(metaApiConfig());
  } catch (e: any) {
    return await refuse(`broker symbols could not be read (${e?.message ?? e})`, 503);
  }
  const brokerSymbol = resolveBrokerSymbol(order.symbol, symbols);
  if (!brokerSymbol) return await refuse(`the broker account does not offer ${order.symbol}`);

  const clientId = ownerClientId(crypto.randomUUID());
  const body = ownerOrderBody(order, brokerSymbol, clientId, decimalsFor(order.symbol));
  const result = await placeRawOrder(metaApiConfig(), body);
  const record = { order, equity: account.equity, client_id: clientId, broker_symbol: brokerSymbol };
  if (!result.ok) {
    await audit("OWNER_ORDER_FAILED", { ...record, error: result.error, unconfirmed: result.unconfirmed });
    if (result.unconfirmed) {
      await notifyTelegram(`🚨 <b>CHECK BROKER:</b> owner ${order.symbol} ${order.side} ${order.kind} (${order.volume} lots) may be at the broker (${clientId}).`);
    }
    return reply(502, { ok: false, reason: result.error, unconfirmed: result.unconfirmed, client_id: clientId });
  }
  await audit("OWNER_ORDER_PLACED", { ...record, ticket: result.ticket, pending: result.pending });
  console.log(`[Owner Order] ${order.side} ${order.kind} ${order.volume} ${order.symbol} @ ${order.entry}, SL ${order.stopLoss}, TP ${order.takeProfit}, risk $${order.riskUsd}, ticket ${result.ticket}.`);
  return reply(200, { ok: true, ticket: result.ticket, pending: result.pending, client_id: clientId, order });
}

/**
 * OWNER_CANCEL: cancel one pending owner order on the master broker account. Body:
 * { action: "OWNER_CANCEL", user_id, order_id }. Allowed while auto-trading is paused (it only
 * removes exposure). Only orders recorded by OWNER_ORDER_PLACED qualify (ownerCancelTarget).
 * Audits OWNER_ORDER_CANCELLED, OWNER_CANCEL_REJECTED or OWNER_CANCEL_FAILED.
 */
async function handleOwnerCancel(supabase: any, payload: WebhookPayload): Promise<Response> {
  const reply = (status: number, body: Record<string, unknown>) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const audit = (action: string, payload_json: Record<string, unknown>) =>
    insertAuditLog(supabase, { actor_type: "USER", actor_id: payload.user_id, action, entity_type: "broker_order", payload_json });
  const orderId = String((payload as any).order_id ?? "");
  const refuse = async (reason: string, status = 400) => {
    await audit("OWNER_CANCEL_REJECTED", { reason, order_id: orderId });
    return reply(status, { ok: false, reason });
  };

  if (!payload.user_id) return await refuse("user_id is required");
  const { data: master, error: masterErr } = await supabase
    .from("user_risk_settings").select("user_id")
    .eq("user_id", payload.user_id).eq("is_master_account", true).maybeSingle();
  if (masterErr) return await refuse(`master account could not be read (${masterErr.message})`, 503);
  if (!master) return await refuse("only the master account owner can cancel owner orders", 403);

  const { data: placed, error: placedErr } = await supabase
    .from("audit_log").select("payload_json").eq("action", "OWNER_ORDER_PLACED")
    .eq("payload_json->>ticket", orderId).limit(1);
  if (placedErr) return await refuse(`owner order history could not be read (${placedErr.message})`, 503);
  const tickets = (placed ?? []).map((r: any) => String(r.payload_json?.ticket ?? ""));

  const orders = await readBrokerList(metaApiConfig(), "/orders");
  if (!orders.ok) return await refuse(`broker orders could not be read (${orders.reason})`, 503);
  const target = ownerCancelTarget(orderId, tickets, orders.items);
  if (!target.ok) return await refuse(target.reason, target.gone ? 404 : 400);

  const o = target.order;
  const record = {
    order_id: orderId, symbol: o.symbol, type: o.type, volume: o.volume, open_price: o.openPrice,
    expiration_type: o.expirationType ?? null, expiration_time: o.expirationTime ?? null,
  };
  const result = await cancelPendingOrder(metaApiConfig(), orderId);
  if (!result.ok) {
    await audit("OWNER_CANCEL_FAILED", { ...record, error: result.error });
    return reply(502, { ok: false, reason: result.error, order: record });
  }
  await audit("OWNER_ORDER_CANCELLED", { ...record, already_gone: Boolean(result.alreadyGone) });
  console.log(`[Owner Cancel] Cancelled ${o.type} ${o.volume} ${o.symbol} @ ${o.openPrice}, order ${orderId}.`);
  return reply(200, { ok: true, cancelled: orderId, already_gone: Boolean(result.alreadyGone), order: record });
}

async function processRetryQueue(_supabase: any) {
  // meta_api_retry_queue was deprecated and dropped in migration 20260822000001_metaapi_cleanup.sql
  // in favor of zero-latency MT5 VPS execution architecture.
  return { status: "success", message: "Deprecated queue inactive", processed: 0, results: [] };
}



serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*" } });
  }
  try {
    const payload: WebhookPayload = await req.json().catch(() => ({}));
    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { db: { schema: 'invest' } });

    const isDefensiveAction =
      payload.action === "MANAGE_POSITIONS" ||
      payload.action === "WEEKEND_DEFENSE" ||
      payload.action === "AUTO_EJECT" ||
      payload.action === "EXECUTE_PENDING" ||
      payload.action === "PROCESS_RETRIES" ||
      (payload.type === "UPDATE" && payload.record?.status === "REJECTED");

    // --- SECURITY AUTHORIZATION CHECK ---
    const webhookSecret = req.headers.get("x-webhook-secret");
    const cronSecretHeader = req.headers.get("x-cron-secret");
    const authHeader = req.headers.get("Authorization");
    const expectedWebhookSecret = Deno.env.get("WEBHOOK_SECRET");
    const cronSecretEnv = Deno.env.get("CRON_SECRET");

    if (cronSecretHeader && cronSecretEnv && await safeEqual(cronSecretHeader, cronSecretEnv)) {
      // Authorized via cron
    } else if (authHeader && await safeEqual(authHeader, `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`)) {
      // Authorized via service role key
    } else if (webhookSecret) {
      if (!expectedWebhookSecret || !(await safeEqual(webhookSecret, expectedWebhookSecret))) {
        return new Response("Unauthorized Webhook Secret", { status: 401 });
      }
    } else if (authHeader) {
      const token = authHeader.replace("Bearer ", "");
      const { data: { user }, error: authError } = await (supabase.auth as any).getUser(token);
      
      if (authError || !user) {
        return new Response("Unauthorized JWT", { status: 401 });
      }
      
      // A signed-in user may only run a manual trade for themselves, and only if
      // they are an admin. Every other action, and any database webhook payload,
      // needs the cron secret, the webhook secret or the service role key.
      if ((payload.action !== "MANUAL_EXECUTION" && payload.action !== "OWNER_ORDER" && payload.action !== "OWNER_CANCEL") || payload.type || payload.record) {
        return new Response("Forbidden: action not allowed for user sessions", { status: 403 });
      }
      if (payload.user_id !== user.id) {
        return new Response("Forbidden: JWT does not match payload user_id", { status: 403 });
      }
      const { data: caller } = await supabase.from("users").select("is_admin").eq("id", user.id).maybeSingle();
      if (caller?.is_admin !== true) {
        return new Response("Forbidden: admin only", { status: 403 });
      }
    } else {
      return new Response("Unauthorized: Missing credentials", { status: 401 });
    }
    // --- END SECURITY CHECK ---

    // Cancelling an owner order only removes exposure, so it runs even while auto-trading is paused.
    if (payload.action === "OWNER_CANCEL") {
      return await handleOwnerCancel(supabase, payload);
    }

    // Kill switch runs after authentication so unauthenticated callers learn nothing.
    const autoTrading = await isAutoTradingEnabled(supabase);
    if (!autoTrading && !isDefensiveAction) {
      console.log("[Agent Guard] Skipped: Auto-trading is disabled.");
      return new Response(JSON.stringify({ ok: true, message: "Auto-trading is paused" }), { headers: { "content-type": "application/json" } });
    }

    if (payload.action === "OWNER_ORDER") {
      return await handleOwnerOrder(supabase, payload);
    }

    // --- AUTO-EJECT LOGIC (Signal Invalidation Webhook) ---
    const isAutoEjectWebhook = payload.type === "UPDATE" && payload.table === "trade_opportunities" && payload.record?.status === "REJECTED";
    if (payload.action === "AUTO_EJECT" || isAutoEjectWebhook) {
      const signal = payload.record || (payload.opportunity_id ? (await supabase.from("trade_opportunities").select("*").eq("id", payload.opportunity_id).single()).data : null);
      const oldSignal = payload.old_record;

      if (!signal || !signal.id) return new Response("No valid signal record provided for auto-eject", { status: 400 });
      if (oldSignal && oldSignal.status === "REJECTED") {
        return new Response("Signal is not newly rejected. Ignoring.", { status: 200 });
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
      const isVpsAlive = isVpsActive(EXECUTION_PROVIDER, vpsSettings?.vps_last_heartbeat);

      let closedCount = 0;
      let errorCount = 0;

      for (const trade of openTrades) {
        if (!trade.meta_api_order_id) continue;
        try {
          if (isVpsAlive) {
            await supabase.from("user_trades").update({ status: "VPS_CLOSE", error_message: "AI Auto-Eject Triggered" }).eq("meta_api_order_id", trade.meta_api_order_id);
            closedCount++;
          } else if (META_API_TOKEN && META_API_ACCOUNT_ID) {
            const closeRes = await fetch(`${META_API_BASE_URL}/users/current/accounts/${META_API_ACCOUNT_ID}/trade`, {
              method: "POST",
              headers: { "auth-token": META_API_TOKEN, "Content-Type": "application/json" },
              body: JSON.stringify({ actionType: "POSITION_CLOSE_ID", positionId: trade.meta_api_order_id })
            });
            if (closeRes.ok) {
              await supabase.from("user_trades").update({ status: "CLOSED", error_message: "AI Auto-Eject (MetaAPI)" }).eq("meta_api_order_id", trade.meta_api_order_id);
              closedCount++;
            } else {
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
      const isVpsAlive = isVpsActive(EXECUTION_PROVIDER, vpsSettings?.vps_last_heartbeat);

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

      let closedCount = 0, movedToBeCount = 0, errorCount = 0, skippedCount = 0;
      const closedSymbols: string[] = [];
      const beSymbols: string[] = [];
      const skippedSymbols: string[] = [];

      for (const orderId of uniqueOrders) {
        try {
          const tradeData = openTrades.find((t: any) => t.meta_api_order_id === orderId);
          if (!tradeData) continue;
          const symbol = tradeData.symbol;

          // Act only on a verified broker read. A failed or unclear read skips the
          // position; it is never closed on an estimate from cached prices.
          const read: PositionRead = META_API_TOKEN && META_API_ACCOUNT_ID
            ? await readBrokerPosition(metaApiConfig(), orderId)
            : { kind: "failed", reason: "MetaApi credentials not set" };
          const decision = weekendDefenseDecision(read);

          if (decision.action === "mark_closed") {
            // Position already closed on broker
            await supabase.from("user_trades").update({ status: "CLOSED" }).eq("meta_api_order_id", orderId).eq("status", "OPEN");
            continue;
          }
          if (decision.action === "skip") {
            console.warn(`[Weekend Defense] ${symbol} (${orderId}) skipped: ${decision.reason}. No close or stop change.`);
            skippedSymbols.push(symbol);
            skippedCount++;
            await insertAuditLog(supabase, {
              actor_type: "SYSTEM",
              action: "WEEKEND_DEFENSE_SKIPPED",
              entity_type: "trade",
              entity_id: tradeData.id,
              payload_json: { message: "weekend defense skipped: broker read failed", reason: decision.reason, symbol, meta_api_order_id: orderId },
            });
            continue;
          }

          const profit = decision.profit;
          const openPrice = decision.action === "breakeven" ? decision.openPrice : 0;

          if (decision.action === "close") {
            console.log(`[Weekend Defense] ${symbol} (${orderId}) LOSER (profit $${profit.toFixed(2)}). CLOSING via ${isVpsAlive ? "VPS" : "MetaAPI"}.`);
            if (!DRY_RUN) {
              if (isVpsAlive) {
                await supabase.from("user_trades").update({ status: "VPS_CLOSE", error_message: "Weekend Defense Liquidation" }).eq("meta_api_order_id", orderId);
                closedSymbols.push(`${symbol} (via VPS)`);
                closedCount++;
              } else if (META_API_TOKEN && META_API_ACCOUNT_ID) {
                // closePosition checks the broker's numericCode, not just HTTP 200.
                const closeRes = await closePosition(metaApiConfig(), orderId);
                if (closeRes.ok) {
                  await supabase.from("user_trades").update({ status: "CLOSED", error_message: "Weekend Defense (MetaAPI)" }).eq("meta_api_order_id", orderId);
                  closedSymbols.push(`${symbol} ($${profit.toFixed(2)})`);
                  closedCount++;
                } else {
                  console.error(`[Weekend Defense] Close failed for ${orderId}: ${closeRes.error}`);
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
                // Both SL and TP must be sent; without a known TP the modify is skipped
                // rather than deleting the broker take profit.
                const modRes = await modifyPosition(metaApiConfig(), orderId, openPrice, decision.takeProfit);
                if (!modRes.ok) console.error(`[Weekend Defense] Break-even modify skipped/failed for ${orderId}: ${modRes.error}`);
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

      const report = { status: DRY_RUN ? "DRY_RUN_COMPLETE" : "EXECUTION_COMPLETE", evaluated: uniqueOrders.length, closed_at_market: closedCount, sl_moved_to_be: movedToBeCount, skipped_broker_read_failed: skippedCount, errors: errorCount };
      const tgLines = [
        `🛡️ <b>Weekend Defense Complete${DRY_RUN ? " (DRY RUN)" : ""}</b>`,
        ``,
        `📊 <b>Summary (${uniqueOrders.length} positions evaluated):</b>`,
        closedCount > 0 ? `❌ Closed ${closedCount} losers: ${closedSymbols.join(", ")}` : `✅ No losing positions`,
        movedToBeCount > 0 ? `🔒 SL → Break-Even on ${movedToBeCount}: ${beSymbols.join(", ")}` : `ℹ️ No profitable positions to protect`,
        skippedCount > 0 ? `⏸️ Skipped ${skippedCount} (broker read failed, left untouched): ${skippedSymbols.join(", ")}` : "",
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
       const entryPrice = opp?.entry_plan_json?.executed_price || opp?.entry_plan_json?.price || opp?.entry_plan_json?.entry_price || opp?.entry_plan_json?.limit_price;
       
       if (!entryPrice || !trade.meta_api_order_id) {
           return new Response("Runner handoff skipped: no entry price or broker ticket", { status: 409 });
       }

       // Move SL to break-even while keeping the broker's current TP (MetaApi needs both).
       let handoffError: string | undefined;
       try {
           const position = await getPosition(metaApiConfig(), trade.meta_api_order_id);
           if (!position) {
               handoffError = "position no longer open at the broker";
           } else {
               const res = await modifyPosition(metaApiConfig(), trade.meta_api_order_id, Number(entryPrice), Number(position.takeProfit));
               handoffError = res.error;
           }
       } catch (err: any) {
           handoffError = err.message;
       }
       if (handoffError) {
           console.error(`[Runner Handoff] Break-even modify failed for ${trade.meta_api_order_id}: ${handoffError}`);
           return new Response(JSON.stringify({ ok: false, error: handoffError }), { status: 502, headers: { "Content-Type": "application/json" } });
       }
       console.log(`[Runner Handoff] Moved ${trade.meta_api_order_id} stop loss to break-even (${entryPrice}).`);

       // Transfer ownership to agent-swing for extended TP management (only after the broker confirmed).
       await supabase.from("trade_opportunities").update({ source: "agent-swing", ai_summary: (opp?.ai_summary ?? "") + "\n\n[Runner Handoff] Upgraded to Swing Trade. Stop loss moved to Break-Even." }).eq("id", trade.opportunity_id);
       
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

       if (modType === "TIGHTEN_STOP" && newSl) {
           const updatedJson = { ...opp.stop_plan_json, stop: newSl };
           await supabase.from("trade_opportunities").update({ 
               stop_plan_json: updatedJson,
               ai_risks: opp.ai_risks + `\n[agent-risk] Stop Loss dynamically tightened to ${newSl}`
           }).eq("id", oppId);
           console.log(`[Order Modify] Tightened stop loss for ${opp.symbol} to ${newSl}`);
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
      await executePendingOrders(supabase).catch((err) => console.error("[Position Manager] Pending orders error:", err));
      await processRetryQueue(supabase).catch((err) => console.error("[Position Manager] Retry queue error:", err));
      await closeQueuedPositions(supabase).catch((err) => console.error("[Position Manager] Queued close error:", err));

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
      const isVpsAlive = isVpsActive(EXECUTION_PROVIDER, vpsSettings?.vps_last_heartbeat);
      if (EXECUTION_PROVIDER === "vps" && !isVpsAlive) {
         console.warn("[Position Manager] WARNING: VPS Heartbeat is DEAD. Failing over to MetaAPI for all modifications.");
      }

      // Broker orders and positions the platform placed: every meta_api_order_id it
      // has ever recorded, whatever the status. Anything else on the account was
      // opened by hand and is never cancelled, closed or modified from here.
      const platformOrderIds = new Set<string>();
      {
        const { data: ownRows, error: ownErr } = await supabase
          .from("user_trades")
          .select("meta_api_order_id")
          .not("meta_api_order_id", "is", null);
        if (ownErr) {
          // Without this list a manual order could look like an orphan, so skip the sweep.
          console.error("[Position Manager] Could not load platform order IDs; skipping broker sweep:", ownErr.message);
          return new Response(JSON.stringify({ error: "could not load platform order ids" }), { status: 500 });
        }
        for (const r of ownRows ?? []) platformOrderIds.add(String(r.meta_api_order_id));
      }

      // --- REVERSE SYNC: ORPHAN RECOVERY & PENDING ORDERS ---
      // Both broker lists must be read before any status changes. If either read
      // fails, the pending-order map would be empty and live pending orders would
      // later look absent (404 on /positions/{id}) and be marked CLOSED, so the
      // per-trade sweep is skipped for this cycle.
      const pendingOrdersMap = new Map<string, any>();
      const syncGate = reverseSyncGate(
        await readBrokerList(metaApiConfig(), "/positions"),
        await readBrokerList(metaApiConfig(), "/orders"),
      );
      if (!syncGate.proceed) {
        console.error(`[Position Manager] Reverse sync aborted, no status changes this cycle: ${syncGate.reason}`);
        await insertAuditLog(supabase, {
          actor_type: "SYSTEM",
          action: "REVERSE_SYNC_SKIPPED",
          entity_type: "system",
          entity_id: "global",
          payload_json: { message: "reverse sync skipped: broker read failed", reason: syncGate.reason },
        });
        // The news shield works from the database and the event calendar; with an
        // empty pending-order map it cancels no broker orders.
        await evaluateNewsDefenseShield(supabase, openTrades, pendingOrdersMap, isVpsAlive).catch((err) => {
          console.error("[Position Manager] News defense shield error:", err);
        });
        return new Response(JSON.stringify({ ok: false, skipped: "broker read failed", reason: syncGate.reason }), {
          status: 503, headers: { "Content-Type": "application/json" },
        });
      }
      // Every platform pending order is known before anything below can fail part-way.
      for (const ord of syncGate.orders) {
        if (platformOrderIds.has(String(ord.id))) pendingOrdersMap.set(ord.id, ord);
      }
      try {
          for (const pos of syncGate.positions) {
             const posId = pos.id;
              if (!knownMap.has(posId)) {
                 // A broker position no active row tracks. Re-open it only if the platform placed it
                 // (a user_trades row carries its ID, e.g. one wrongly marked closed); a position
                 // opened by hand has no row and is left alone.
                 const { data: recovered } = await supabase.from("user_trades")
                   .update({ status: "OPEN", open_price: pos.openPrice || null })
                   .eq("meta_api_order_id", posId)
                   .select("id");
                 if (!recovered || recovered.length === 0) {
                    console.log(`[Position Manager] Reverse-Sync: broker position ${posId} (${pos.symbol}) was not placed by the platform (manual trade); left alone.`);
                    continue;
                 }
                 console.log(`[Position Manager] Reverse-Sync: platform trade ${posId} (${pos.symbol}) is open at the broker but was not marked open; re-opened it in user_trades.`);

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

           for (const ord of syncGate.orders) {
              // Manual orders (not placed by the platform) are left alone.
              if (!platformOrderIds.has(String(ord.id))) continue;

              // Cancel a platform pending order that no active trade tracks any more and is > 8h old.
              if (!knownMap.has(ord.id)) {
                 const orderTime = ord.time ? new Date(ord.time).getTime() : 0;
                 const ageHours = (Date.now() - orderTime) / (1000 * 60 * 60);
                 if (ageHours >= 8) {
                    console.log(`[Position Manager] Garbage Collection: Cancelling orphaned broker pending order ${ord.id} (${ord.symbol}, ${ageHours.toFixed(1)}h old)...`);
                    const cancelRes = await fetch(`${META_API_BASE_URL}/users/current/accounts/${META_API_ACCOUNT_ID}/trade`, {
                      method: "POST", headers: { "auth-token": META_API_TOKEN, "Content-Type": "application/json" },
                      body: JSON.stringify({ actionType: "ORDER_CANCEL", orderId: ord.id })
                    });
                    if (!cancelRes.ok) {
                      console.error(`[Position Manager] Cancel of ${ord.id} failed: HTTP ${cancelRes.status}`);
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
      // Missing data does not trigger de-leveraging; an explicit insolvent verdict does.
      const isSolvent = parseTreasuryStatus(treasurySetting?.value).is_solvent !== false;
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
                  const entryPrice = opp?.entry_plan_json?.executed_price || opp?.entry_plan_json?.price || opp?.entry_plan_json?.suggested_entry_price;
                  const isLong = trade.side === "LONG" || trade.side === "BUY";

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
                   await fetch(`${META_API_BASE_URL}/users/current/accounts/${META_API_ACCOUNT_ID}/trade`, {
                     method: "POST", headers: { "auth-token": META_API_TOKEN, "Content-Type": "application/json" },
                     body: JSON.stringify({ actionType: "ORDER_CANCEL", orderId })
                   });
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
                 const currentPrice = snap?.c || (trade.trade_opportunities?.entry_plan_json?.executed_price || trade.trade_opportunities?.entry_plan_json?.price || 0);
                 const entryPrice = trade.open_price || trade.trade_opportunities?.entry_plan_json?.executed_price || trade.trade_opportunities?.entry_plan_json?.price || currentPrice;
                 const isLong = trade.side === "LONG" || trade.side === "BUY";
                 const syntheticProfit = isLong ? (currentPrice - entryPrice) : (entryPrice - currentPrice);

                 // Without a live price the profit is unknown (NaN), not 0.
                 const knownProfit = snap?.c ? syntheticProfit : NaN;
                 position = { 
                    unrealizedProfit: knownProfit, 
                    profit: knownProfit, 
                    currentPrice,
                    stopLoss: trade.trade_opportunities?.stop_plan_json?.stop || trade.trade_opportunities?.stop_plan_json?.initial || 0,
                    takeProfit: trade.trade_opportunities?.take_profit_json?.tp || 0,
                    volume: trade.volume || 0.01 
                 };
             } else {
                 const posRes = await fetch(
                   `${META_API_BASE_URL}/users/current/accounts/${META_API_ACCOUNT_ID}/positions/${orderId}`,
                   { signal: AbortSignal.timeout(20_000), headers: { "auth-token": META_API_TOKEN } }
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
             const isOpposite = latestSignal.side !== trade.side;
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
                         const closeRes = await fetch(`${META_API_BASE_URL}/users/current/accounts/${META_API_ACCOUNT_ID}/trade`, {
                             method: "POST",
                             headers: { "auth-token": META_API_TOKEN, "Content-Type": "application/json" },
                             body: JSON.stringify(payload)
                         });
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
              try {
                await fetch(`${META_API_BASE_URL}/users/current/accounts/${META_API_ACCOUNT_ID}/trade`, {
                  method: "POST",
                  headers: { "auth-token": META_API_TOKEN, "Content-Type": "application/json" },
                  body: JSON.stringify(payload),
                });
              } catch (e) {
                console.warn(`[Position Manager] MetaAPI order cancel error:`, e);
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
            const isLong = trade.side === "LONG";
            const breachedPivot = isLong ? (ptiSnap.c <= pivotPoint) : (ptiSnap.c >= pivotPoint);
            if (breachedPivot) {
              console.log(`[Position Manager] Structural Invalidation for pending order ${orderId} on ${trade.symbol}! Market breached Pivot ${pivotPoint} (Current: ${ptiSnap.c}). Cancelling toxic pending order.`);
              const payload = { actionType: "ORDER_CANCEL", orderId };
              if (isVpsAlive) {
                await supabase.from("user_trades").update({ status: "VPS_CLOSE", error_message: `Structural Invalidation: Market breached Pivot ${pivotPoint} prior to fill` }).eq("meta_api_order_id", orderId);
              } else {
                try {
                  await fetch(`${META_API_BASE_URL}/users/current/accounts/${META_API_ACCOUNT_ID}/trade`, {
                    method: "POST",
                    headers: { "auth-token": META_API_TOKEN, "Content-Type": "application/json" },
                    body: JSON.stringify(payload),
                  });
                } catch (e) {
                  console.warn(`[Position Manager] MetaAPI order cancel error:`, e);
                }
                await supabase.from("user_trades").update({ status: "CLOSED", error_message: `Structural Invalidation: Market breached Pivot ${pivotPoint} prior to fill` }).eq("meta_api_order_id", orderId);
              }
              moves.push({ symbol: trade.symbol, action: "Structural Invalidation Pending Order Cancel", from: 0, to: 0 });
              continue;
            }
          }

          // --- 1C. BAR-CLOSE PIVOT INVALIDATION (Trading Central Methodology) ---
          if (!isPendingOrder && ptiSnap && ptiSnap.c && pivotPoint) {
            const isLong = trade.side === "LONG";
            const candleClosedBeyondPivot = isLong ? (ptiSnap.c < pivotPoint) : (ptiSnap.c > pivotPoint);
            
            if (candleClosedBeyondPivot) {
              console.log(`[Position Manager] Bar-Close Pivot Invalidation triggered for ${trade.symbol}! Closed at ${ptiSnap.c} beyond Pivot ${pivotPoint}. Closing position ${orderId}.`);
              const actionType = "POSITION_CLOSE_ID";
              const payload = { actionType, positionId: orderId };
              
              if (isVpsAlive && trade.status !== "VPS_CLOSE") {
                await supabase.from("user_trades").update({ status: "VPS_CLOSE", error_message: `Bar-Close Pivot Invalidation (Closed at ${ptiSnap.c} beyond Pivot ${pivotPoint})` }).eq("meta_api_order_id", orderId);
                moves.push({ symbol: trade.symbol, action: "Bar-Close Pivot Invalidation (VPS Routed)", from: 0, to: 0 });
              } else if (trade.status !== "CLOSED") {
                const closeRes = await fetch(`${META_API_BASE_URL}/users/current/accounts/${META_API_ACCOUNT_ID}/trade`, {
                  method: "POST",
                  headers: { "auth-token": META_API_TOKEN, "Content-Type": "application/json" },
                  body: JSON.stringify(payload),
                });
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
             // An unknown profit is not a loss: it must not trigger the 50% partial close.
             const knownProfit = brokerProfit(position);
             if (knownProfit === null) {
                console.warn(`[Position Manager] DE-LEVERAGING skipped for ${orderId} (${trade.symbol}): profit unknown.`);
                continue;
             }
             const profit = knownProfit;
             const currentVol = Number(position.volume) || 0.01;
             const entryPrice = Number(trade.open_price) || Number(position.openPrice) || opp.entry_plan_json?.executed_price || opp.entry_plan_json?.price || opp.entry_plan_json?.entry_price;
             
             if (profit > 0 && entryPrice) {
                 const isLong = trade.side === "LONG" || trade.side === "BUY";
                 const dec = getDecimals(trade.symbol);
                 const origStop = riskBasisStop(opp.stop_plan_json) || entryPrice * 0.99;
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
                   await fetch(`${META_API_BASE_URL}/users/current/accounts/${META_API_ACCOUNT_ID}/trade`, {
                       method: "POST",
                       headers: { "auth-token": META_API_TOKEN, "Content-Type": "application/json" },
                       body: JSON.stringify(modifyPayload)
                   });
                 }
             } else if (currentVol > 0.01) {
                 // Losing: Partial Close by 50%
                 console.log(`[Position Manager] DE-LEVERAGING: Partially closing 50% of ${orderId} (${trade.symbol}).`);
                 const newVol = Math.max(0.01, Math.floor((currentVol / 2) * 100) / 100);
                 await fetch(`${META_API_BASE_URL}/users/current/accounts/${META_API_ACCOUNT_ID}/trade`, {
                     method: "POST",
                     headers: { "auth-token": META_API_TOKEN, "Content-Type": "application/json" },
                     body: JSON.stringify({ actionType: "POSITION_CLOSE_ID", positionId: orderId, volume: currentVol - newVol })
                 });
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
            const entryPrice = opp.entry_plan_json?.executed_price || opp.entry_plan_json?.price || opp.entry_plan_json?.entry_price;

            if (profit > 0 && entryPrice) {
              const isLong = trade.side === "LONG" || trade.side === "BUY";
              const dec = getDecimals(trade.symbol);
              const origStop = riskBasisStop(opp.stop_plan_json) || entryPrice * 0.99;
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
                await fetch(`${META_API_BASE_URL}/users/current/accounts/${META_API_ACCOUNT_ID}/trade`, {
                  method: "POST",
                  headers: { "auth-token": META_API_TOKEN, "Content-Type": "application/json" },
                  body: JSON.stringify(modifyPayload)
                });
              }
              continue;
            }

            if (isCashSessionAsset) {
              console.log(`[Position Manager] EOD CASH SESSION LIQUIDATION: Closing Scalp ${orderId} for ${trade.symbol} at ${nyHour}:00 NY Time.`);
              try {
                if (isVpsAlive) {
                  await supabase.from("user_trades").update({ status: "VPS_CLOSE", error_message: "EOD Liquidation (4 PM NY Cash Close)" }).eq("meta_api_order_id", orderId);
                } else {
                  await fetch(`${META_API_BASE_URL}/users/current/accounts/${META_API_ACCOUNT_ID}/trade`, {
                    method: "POST",
                    headers: { "auth-token": META_API_TOKEN, "Content-Type": "application/json" },
                    body: JSON.stringify({ actionType: "POSITION_CLOSE_ID", positionId: orderId })
                  });
                  await supabase.from("user_trades").update({ status: "CLOSED", error_message: "EOD Liquidation (4 PM NY Cash Close)", close_price: position.currentPrice, profit_usd: position.profit }).eq("meta_api_order_id", orderId);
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

          const entryPrice = Number(trade.open_price) || Number(position.openPrice) || opp.entry_plan_json?.executed_price || opp.entry_plan_json?.price || opp.entry_plan_json?.entry_price;
          // R is measured from the stop actually sent at execution, not the agent's tighter plan (E1).
          const originalSl = riskBasisStop(opp.stop_plan_json);
          const originalTp = opp.take_profit_json?.tp;

          if (!entryPrice || !originalSl) continue;

          const currentPrice = Number(position.currentPrice);
          const currentSl = Number(position.stopLoss) || originalSl;
          const profit = Number(position.profit) || 0;
          const riskDist = Math.abs(entryPrice - originalSl);
          
          if (riskDist === 0) continue;

          const isLong = trade.side === "LONG";
          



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

                const modRes = await fetch(`${META_API_BASE_URL}/users/current/accounts/${META_API_ACCOUNT_ID}/trade`, {
                   method: "POST",
                   headers: { "auth-token": META_API_TOKEN, "Content-Type": "application/json" },
                   body: JSON.stringify(modifyPayload)
                });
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
          await sendTelegramMessage({ token: TG_TOKEN, chatId: TG_CHAT, text: lines.join("\n"), parseMode: "HTML" });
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
    let isManual = payload.action === "MANUAL_EXECUTION";

    if (isManual) {
      if (!payload.opportunity_id) return new Response("Missing opportunity_id", { status: 400 });
      const { data: oppData } = await supabase.from("trade_opportunities").select("*").eq("id", payload.opportunity_id).single();
      if (!oppData) return new Response("Signal not found", { status: 404 });
      signal = oppData;
      // One execution per signal (E5). Refuse when trade legs already exist or another run holds
      // the claim, then claim with a compare-and-set on the execution_claimed_at value read above,
      // so two clicks (or a click and the APPROVED webhook) cannot both execute it.
      const { count: legCount, error: legErr } = await supabase
        .from("user_trades")
        .select("id", { count: "exact", head: true })
        .eq("opportunity_id", signal.id);
      const decision = manualClaimDecision(signal, legErr ? null : (legCount ?? 0));
      if (!decision.claim) {
        console.log(`[Manual Execution] Refused for ${signal.symbol} (${signal.id}): ${decision.reason}`);
        return new Response(JSON.stringify({ success: false, message: `Not executed: ${decision.reason}` }), { status: 409, headers: { "Content-Type": "application/json" } });
      }
      // Mark the signal as claimed in the same update that (re-)approves it, so the
      // APPROVED trigger's webhook finds it claimed and does not execute it again.
      const claimUpdate: Record<string, any> = { execution_claimed_at: new Date().toISOString() };
      if (signal.status !== "APPROVED") {
        console.log(`[Manual Execution] Re-approving ${signal.symbol} (ID: ${signal.id}) for manual operator execution.`);
        Object.assign(claimUpdate, { status: "APPROVED", closed_at: null });
      }
      let claimQuery = supabase.from("trade_opportunities").update(claimUpdate).eq("id", signal.id);
      claimQuery = signal.execution_claimed_at
        ? claimQuery.eq("execution_claimed_at", signal.execution_claimed_at)
        : claimQuery.is("execution_claimed_at", null);
      const { data: claimedRows, error: claimErr } = await claimQuery.select("id");
      if (claimErr) return new Response(`Could not claim signal: ${claimErr.message}`, { status: 500 });
      if (!claimedRows || claimedRows.length === 0) {
        console.log(`[Manual Execution] ${signal.symbol} (${signal.id}) was claimed by another run. Not executing twice.`);
        return new Response(JSON.stringify({ success: false, message: "Not executed: signal already claimed for execution." }), { status: 409, headers: { "Content-Type": "application/json" } });
      }
      signal.status = "APPROVED";
    } else {
      if (payload.type !== "INSERT" && payload.type !== "UPDATE") return new Response("Ignored non-actionable webhook", { status: 200 });
      signal = payload.record;
      const oldSignal = (payload as any).old_record;
      if (payload.type === "UPDATE" && oldSignal && oldSignal.status === "APPROVED") {
        return new Response("Signal was already approved. Ignoring.", { status: 200 });
      }
    }

    if (signal.status !== "APPROVED") {
      return new Response("Signal not approved.", { status: 200 });
    }

    // Claim the signal atomically: only one webhook delivery or run may execute it.
    if (!isManual) {
      const { data: claimed, error: claimErr } = await supabase
        .from("trade_opportunities")
        .update({ execution_claimed_at: new Date().toISOString() })
        .eq("id", signal.id)
        .eq("status", "APPROVED")
        .is("execution_claimed_at", null)
        .select("id");
      if (claimErr) return new Response(`Could not claim signal: ${claimErr.message}`, { status: 500 });
      if (!claimed || claimed.length === 0) {
        console.log(`[PAMM Router] ${signal.symbol} (${signal.id}) already claimed for execution. Ignoring duplicate.`);
        return new Response("Signal already claimed for execution.", { status: 200 });
      }
    }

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
      return new Response(`Skipped execution for ${signalTier}`, { status: 200 });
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
        return new Response(`Blocked by Kill Zone filter at ${currentHourUTC}:00 UTC`, { status: 200 });
      }
    }

    // Fetch all active funded users in the PAMM
    const { data: users, error: usersError } = await supabase
      .from("user_risk_settings")
      .select("*")
      .gt("portfolio_capital", 0);

    // Fetch Global Pyramiding with House Money (PHM) Settings. PHM can only lower risk now
    // (cappedRiskPct), so an unreadable setting is safe to ignore.
    const { data: sysSettings } = await supabase.from("system_settings").select("value").eq("key", "phm_settings").maybeSingle();
    const phmSettings = sysSettings?.value || { active: false, floor_capital: 0, risk_pct: 0.01 };

    if (usersError || !users || users.length === 0) {
      const rejectReason = `Rejected: No funded PAMM users found.`;
      await supabase.from("trade_opportunities").update({ status: "REJECTED", ai_summary: signal.ai_summary + "\n\n[Execution Desk] " + rejectReason, ai_risks: rejectReason }).eq("id", signal.id);
      return new Response("No funded PAMM users found.", { status: 200 });
    }

    // --- LIVE BROKER EQUITY (sizing source for real orders) ---
    // Live orders are sized from min(stored capital, broker equity), never from a stored or default
    // capital alone. When any account in this run would trade live and the equity read fails,
    // nothing is traded (fail closed).
    const runUsers = users.filter((u: any) => !(isManual && payload.user_id && payload.user_id !== u.user_id));
    const userIsLive = (u: any) => Boolean(u.is_live_execution_enabled && (u.auto_trade_enabled || isManual));
    let liveEquity: number | null = null;
    if (runUsers.some(userIsLive)) {
      let reason: string;
      try {
        const read = await readBrokerAccount(metaApiConfig());
        if (read.ok) {
          liveEquity = read.equity;
          reason = "";
          console.log(`[PAMM Router] Broker equity ${read.equity} (balance ${read.balance}, free margin ${read.freeMargin}).`);
        } else {
          reason = read.reason;
        }
      } catch (e: any) {
        reason = e?.message ?? String(e);
      }
      if (liveEquity === null) {
        return await rejectExecution(supabase, signal, "EXECUTION_BLOCKED_NO_BROKER_EQUITY",
          `live broker equity could not be read (${reason}), so the trade cannot be sized safely.`);
      }
    }

    // Sizing and the drawdown limits use the agents' equity: broker equity without the floating
    // P&L of positions the platform did not open (the owner's manual trades). If the positions or
    // the platform's own IDs cannot be read, raw equity is used (it still counts manual losses,
    // so it is never the looser choice). The account-wide open-risk cap (E4) keeps raw equity.
    let sizingEquity: number | null = liveEquity;
    if (liveEquity !== null) {
      const [positionsRead, trackedRead] = await Promise.all([
        readBrokerList(metaApiConfig(), "/positions"),
        supabase.from("user_trades").select("meta_api_order_id")
          .in("status", [...ACTIVE_TRADE_STATUSES]).not("meta_api_order_id", "is", null),
      ]);
      if (positionsRead.ok && !trackedRead.error) {
        const tracked = new Set<string>((trackedRead.data ?? []).map((r: any) => String(r.meta_api_order_id)));
        const manual = manualFloatingPnl(positionsRead.items, tracked);
        sizingEquity = agentEquity(liveEquity, manual);
        if (manual !== null && manual !== 0) {
          console.log(`[PAMM Router] Agents' equity ${sizingEquity} (broker equity ${liveEquity}, manual positions floating ${manual}).`);
        } else if (manual === null) {
          console.warn("[PAMM Router] A manual position has no readable profit; sizing on raw broker equity.");
        }
      } else {
        console.warn(`[PAMM Router] Positions could not be read (${positionsRead.ok ? trackedRead.error?.message : positionsRead.reason}); sizing on raw broker equity.`);
      }
    }

    // Prepare execution parameters
    const entryPlan = signal.entry_plan_json || {};
    const stopPlan = signal.stop_plan_json || {};
    let defaultEntryPrice = entryPlan.price || entryPlan.entry_price || entryPlan.limit_price;
    const scaledEntries = entryPlan.scaled_entries && Array.isArray(entryPlan.scaled_entries) && entryPlan.scaled_entries.length > 0
      ? entryPlan.scaled_entries
      : [{ price: defaultEntryPrice, weight: 1.0 }];
    let stopLoss = stopPlan.stop || stopPlan.stop_price;
    let takeProfit = signal.take_profit_json?.tp || signal.take_profit_json?.tp_price;

    // === EXECUTION GUARD 0: NO ORDER WITHOUT A VALID SIDE AND STOP ===
    // Every later stop guard is skipped when the stop is missing, so a signal without one used to go
    // to the broker unprotected. Fail closed instead.
    {
      const sideOk = ["LONG", "SHORT", "BUY", "SELL"].includes(String(signal.side || "").toUpperCase());
      const sl = Number(stopLoss);
      const entryRef = Number(defaultEntryPrice);
      const isLongSide = signal.side === "LONG" || signal.side === "BUY";
      let rejectReason: string | null = null;
      if (!sideOk) rejectReason = `invalid side "${signal.side}"`;
      else if (!Number.isFinite(sl) || sl <= 0) rejectReason = "no valid stop loss";
      else if (Number.isFinite(entryRef) && entryRef > 0 && (isLongSide ? sl >= entryRef : sl <= entryRef)) {
        rejectReason = `stop ${sl} is on the wrong side of entry ${entryRef} for a ${signal.side}`;
      }
      if (rejectReason) {
        const msg = `[Execution Desk] REJECTED: ${rejectReason}.`;
        await supabase.from("trade_opportunities")
          .update({ status: "REJECTED", ai_risks: msg, ai_summary: `${signal.ai_summary || ""}\n\n${msg}` })
          .eq("id", signal.id);
        console.warn(`[Execution Guard] ${signal.symbol}: ${msg}`);
        return new Response(JSON.stringify({ success: true, message: msg }), { status: 200 });
      }
      stopLoss = sl;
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
              const isLong = signal.side === "LONG" || signal.side === "BUY";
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
      const isLong = signal.side === "LONG" || signal.side === "BUY";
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
    if (defaultEntryPrice && stopLoss) {
      const isLong = signal.side === "LONG" || signal.side === "BUY";
      const slOnWrongSide = isLong ? stopLoss >= defaultEntryPrice : stopLoss <= defaultEntryPrice;
      if (slOnWrongSide) {
        // Used to mirror the stop to the other side and trade anyway. A stop on the wrong side means
        // the plan is wrong (often the side), so reject it.
        const msg = `[Execution Desk] REJECTED: stop ${stopLoss} is on the wrong side of entry ${defaultEntryPrice} for a ${signal.side}.`;
        await supabase.from("trade_opportunities")
          .update({ status: "REJECTED", ai_risks: msg, ai_summary: `${signal.ai_summary || ""}\n\n${msg}` })
          .eq("id", signal.id);
        console.warn(`[Execution Guard] ${signal.symbol}: ${msg}`);
        return new Response(JSON.stringify({ success: true, message: msg }), { status: 200 });
      }
    }

    // === EXECUTION GUARD 1C: SPREAD BUFFER ON STOP LOSS ===
    // Pushes the Stop Loss slightly wider to prevent broker spread hunting
    if (defaultEntryPrice && stopLoss) {
      const buffer = SPREAD_BUFFERS[signal.symbol] || 0;
      if (buffer > 0) {
        const isLong = signal.side === "LONG" || signal.side === "BUY";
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
            const correctedSl = signal.side === "LONG"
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
            const isLong = signal.side === "LONG" || signal.side === "BUY";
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
      const isLong = signal.side === "LONG" || signal.side === "BUY";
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

    // === EXECUTION GUARD 2R: NET R:R AFTER STOP ADJUSTMENTS (E1) ===
    // The guards above can widen the stop (ATR floor, spread buffer, minimum distance, pivot buffer)
    // after the agent checked R:R, and none of them moves the target. Re-check net R:R to Target 2
    // with the stop that will actually be sent, at every entry, and refuse below MIN_NET_RR.
    {
      const target2 = Number(signal.take_profit_json?.tp2 || takeProfit || 0);
      const entries = scaledEntries.map((e: any) => Number(e.price || defaultEntryPrice));
      for (const entry of entries) {
        const rr = executionRewardRisk(signal.symbol, signal.side, entry, Number(stopLoss), target2);
        if (!rr.ok) {
          return await rejectExecution(supabase, signal, "EXECUTION_REJECTED_RR_AFTER_STOP_ADJUST", rr.reason, {
            entry, executed_stop: stopLoss, original_stop: signal.stop_plan_json?.initial ?? null, target2, net_rr: rr.net,
          });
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
    const { data: existingActiveTrades, error: existingActiveErr } = await supabase
      .from("user_trades")
      .select("id, opportunity_id, status, created_at, risk_amount")
      .eq("symbol", signal.symbol)
      .neq("opportunity_id", signal.id)
      .in("status", ["OPEN", "PENDING", "VPS_PENDING", "VPS_PROCESSING"]);
    if (existingActiveErr) return await rejectExecution(supabase, signal, "EXECUTION_BLOCKED_RISK_CHECK_FAILED", `risk check "symbol exposure" could not run (${existingActiveErr.message}).`);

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
    const { data: recentLosses, error: recentLossesErr } = await supabase
      .from("user_trades")
      .select("id, symbol, side, closed_at, status")
      .eq("symbol", signal.symbol)
      .eq("side", signal.side)
      .eq("status", "LOST")
      .gte("closed_at", twelveHoursAgo)
      .order("closed_at", { ascending: false })
      .limit(1);
    if (recentLossesErr) return await rejectExecution(supabase, signal, "EXECUTION_BLOCKED_RISK_CHECK_FAILED", `risk check "stop-loss cooldown" could not run (${recentLossesErr.message}).`);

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
    const { data: velocityLockout, error: velocityErr } = await supabase
      .from("market_context")
      .select("id, expires_at")
      .in("symbol", [signal.symbol, "GLOBAL"])
      .eq("macro_bias", "VELOCITY_LOCKOUT")
      .gt("expires_at", new Date().toISOString())
      .limit(1);
    if (velocityErr) return await rejectExecution(supabase, signal, "EXECUTION_BLOCKED_RISK_CHECK_FAILED", `risk check "velocity lockout" could not run (${velocityErr.message}).`);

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
    } else if (signal.side === "LONG") {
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
          
          if (rs.side === signal.side) {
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
      const { data: existingOpenTrades, error: existingOpenErr } = await supabase
        .from("user_trades")
        .select("id")
        .eq("symbol", signal.symbol)
        .neq("opportunity_id", signal.id)
        .in("status", ["OPEN", "VPS_PENDING", "VPS_PROCESSING"]);
      if (existingOpenErr) return await rejectExecution(supabase, signal, "EXECUTION_BLOCKED_RISK_CHECK_FAILED", `risk check "duplicate asset lock" could not run (${existingOpenErr.message}).`);
      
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
        const { data: allActiveTrades, error: allActiveErr } = await supabase
          .from("user_trades")
          .select("symbol, side, risk_amount, opportunity_id")
          .in("status", ["OPEN", "PENDING", "VPS_PENDING", "VPS_PROCESSING"]);
        if (allActiveErr) return await rejectExecution(supabase, signal, "EXECUTION_BLOCKED_RISK_CHECK_FAILED", `risk check "USD basket" could not run (${allActiveErr.message}).`);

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

        const candIsLong = signal.side === "LONG" || signal.side === "BUY";
        const candDir = candIsLong ? 1 : -1;
        const candUsdDir = candDir * candUsdWeight; // +1 = Long USD, -1 = Short USD

        // Master capital and max USD budget (2.0% of capital, e.g. $20.42 on $1021)
        const { data: masterRec, error: masterErr } = await supabase
          .from("user_risk_settings")
          .select("portfolio_capital")
          .eq("is_master_account", true)
          .maybeSingle();

        // Fail closed: no readable master capital means no USD budget, so no trade. Live equity caps it.
        const storedMasterCapital = Number(masterRec?.portfolio_capital);
        if (masterErr || !(storedMasterCapital > 0)) {
          return await rejectExecution(supabase, signal, "EXECUTION_BLOCKED_RISK_CHECK_FAILED",
            `risk check "USD basket" has no master account capital (${masterErr?.message ?? "missing"}).`);
        }
        const masterCapital = sizingEquity !== null ? Math.min(storedMasterCapital, sizingEquity) : storedMasterCapital;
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
        
        const { data: openCorrelatedTrades, error: correlatedErr } = await supabase
          .from("user_trades")
          .select("side, symbol")
          .in("symbol", otherSymbolsInGroup)
          .in("status", ["OPEN", "VPS_PENDING", "VPS_PROCESSING"]);
        if (correlatedErr) return await rejectExecution(supabase, signal, "EXECUTION_BLOCKED_RISK_CHECK_FAILED", `risk check "correlation limits" could not run (${correlatedErr.message}).`);

        if (openCorrelatedTrades && openCorrelatedTrades.length > 0) {
           let sameDirectionCount = 0;
           let oppositeDirectionCount = 0;
           
           for (const trade of openCorrelatedTrades) {
             if (trade.side === signal.side) sameDirectionCount++;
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
    {
       // Fail closed: trade only on an explicit solvent verdict (the value used to be a JSON
       // string that this check read as an object, so it never blocked anything).
       const status = parseTreasuryStatus(treasuryData?.value);
       if (!treasuryAllowsTrading(treasuryData?.value)) {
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

    // Pre-fetch live USDJPY rate for non-USD index/forex point-value conversion (e.g. JP225)
    let usdjpyLiveRate = 154.0;
    try {
      const { data: ujSnap } = await supabase
        .from("market_data_pti")
        .select("c")
        .eq("symbol", "USDJPY")
        .order("ts", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (ujSnap && Number(ujSnap.c) > 0) {
        usdjpyLiveRate = Number(ujSnap.c);
      }
    } catch (_) {}

    const contractSizes: Record<string, number> = {
      UKOIL: 1000, USOIL: 1000, XAUUSD: 100, XAGUSD: 5000,
      US30: 1, NAS100: 1, SPX500: 1, GER30: 1, JP225: 100,
      BTCUSD: 1, ETHUSD: 1,
      EURUSD: 100000, GBPUSD: 100000, USDJPY: 100000,
      AUDUSD: 100000, NZDUSD: 100000, USDCAD: 100000, USDCHF: 100000,
      EURJPY: 100000, GBPJPY: 100000, CADJPY: 100000, AUDJPY: 100000, EURGBP: 100000,
      AAPL: 1, MSFT: 1, NVDA: 1, AMZN: 1, TSLA: 1, META: 1, GOOGL: 1,
    };

    // --- OPEN RISK ACROSS THE BOOK (E4) ---
    // Fail closed: if open legs cannot be read, open risk is unknown and nothing is traded.
    const { data: activeLegs, error: activeLegsErr } = await supabase
      .from("user_trades")
      .select("user_id, status, risk_amount")
      .in("status", [...ACTIVE_TRADE_STATUSES]);
    if (activeLegsErr || !activeLegs) {
      return await rejectExecution(supabase, signal, "EXECUTION_BLOCKED_RISK_CHECK_FAILED",
        `risk check "portfolio open risk" could not run (${activeLegsErr?.message ?? "no data"}).`);
    }
    const allocatedByUser = new Map<string, number>();
    let allocatedLive = 0;
    const blockReasons: string[] = [];

    for (const scaledEntry of scaledEntries) {
      const entryPrice = scaledEntry.price;
      const entryWeight = scaledEntry.weight || 1.0;
      const pointsAtRisk = Math.abs(entryPrice - stopLoss);

      // Profit is paid in the quote currency: CHF, CAD and JPY quotes are converted to dollars (E6).
      const pvUsd = pointValueUsd(signal.symbol, entryPrice, usdjpyLiveRate, contractSizes[signal.symbol]);
      if (pvUsd === null) {
        return await rejectExecution(supabase, signal, "EXECUTION_BLOCKED_RISK_CHECK_FAILED",
          `no dollar point value for ${signal.symbol} at ${entryPrice}, so the trade cannot be sized.`);
      }
      const pointValueUsdForSymbol = pvUsd;

      for (const user of runUsers) {
        const isLiveUser = userIsLive(user);
        const block = (reason: string) => {
          blockReasons.push(`${user.user_id}: ${reason}`);
          console.log(`[Risk Manager] Blocking user ${user.user_id} for ${signal.symbol}: ${reason}`);
        };

        // E2: missing or invalid risk settings mean no trade for this user.
        const settingsProblem = invalidRiskSettings(user);
        if (settingsProblem) { block(settingsProblem); continue; }

        // Live accounts size from min(stored capital, broker equity); paper from stored capital.
        const userCapital = sizingCapital(user.portfolio_capital, sizingEquity, isLiveUser);
        if (userCapital === null) { block("no usable capital or live equity"); continue; }
        const baseRiskPct = Number(user.risk_per_trade_pct);

        let tierRiskModifier = 1.0;
        if (signalTier === "B-Tier") tierRiskModifier = 0.5;

        // --- ALL-TIME DRAWDOWN BREAKER & TIERED RECOVERY MODE ---
        let drawdownModifier = 1.0;
        let isRecoveryMode = false;
        const hwm = Number(user.high_water_mark_equity) || Number(user.portfolio_capital);
        const maxDrawdownPct = Number(user.max_drawdown_pct) || 0.10;
        const hardDrawdownStopPct = maxDrawdownPct * 1.5; // e.g. 15% hard stop

        let effectiveHwm = hwm;
        // House money (PHM) may lower risk but never raise it above the user's own risk (E6).
        const phmApplies = Boolean(phmSettings.active && phmSettings.floor_capital > 0 && userCapital > Number(phmSettings.floor_capital));
        const effectiveRiskPct = cappedRiskPct(baseRiskPct, phmSettings.risk_pct, phmApplies);
        if (phmSettings.active && phmSettings.floor_capital > 0) {
            // Override HWM to force a soft-landing at the PHM Floor
            effectiveHwm = Math.max(hwm, Number(phmSettings.floor_capital));
        }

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
              block(`breached ${(currentDrawdownPct * 100).toFixed(1)}% drawdown (HWM $${effectiveHwm})`);
              continue; // Skips allocating volume to this user
           }
        }

        // --- DAILY DRAWDOWN BREAKER (PROP FIRM RULE, E3) ---
        // Measured on equity (live: min(capital, broker equity)), never skipped: with no starting
        // equity for today, record it first and block if that write fails.
        const daily = dailyLossDecision(userCapital, user.daily_starting_equity, user.max_daily_drawdown_pct);
        if (daily.action === "initialise") {
          const { error: initErr } = await supabase
            .from("user_risk_settings")
            .update({ daily_starting_equity: daily.startingEquity })
            .eq("user_id", user.user_id)
            .is("daily_starting_equity", null);
          if (initErr) { block(`daily starting equity could not be recorded (${initErr.message})`); continue; }
          user.daily_starting_equity = daily.startingEquity;
          console.log(`[Drawdown Breaker] Initialised daily starting equity for ${user.user_id} at ${daily.startingEquity}.`);
        } else if (daily.action === "block" && !isManual) {
          block(daily.reason);
          continue; // Skips allocating volume to this user
        }

        const riskPerTrade = userCapital * effectiveRiskPct * entryWeight * tierRiskModifier * confluenceMultiplier * drawdownModifier * probabilityModifier;
        // Never above the user's own risk per trade, and never above 3% (multipliers cannot raise it).
        const riskBudget = Math.min(riskPerTrade, maxTradeRiskUsd(userCapital, baseRiskPct) * entryWeight);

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

        // --- POSITION SIZE (E6): round down to the step; never clamp up to the minimum lot ---
        let volume: number;
        let riskAmount: number;
        const sized = sizePosition({ riskBudgetUsd: riskBudget, pointsAtRisk, pointValueUsd: pointValueUsdForSymbol, volumeStep, lotCeiling: hardLotCeiling });
        if (sized.ok) {
          volume = sized.volume;
          riskAmount = sized.riskUsd;
        } else {
          // The minimum lot risks more than the budget. A high-confidence limit order may move its
          // entry closer to the stop so the minimum lot fits the budget; otherwise refuse.
          const isLimitOrder = aiOrderType.includes("LIMIT");
          const isHighConfidence = (signal.confidence || 0) >= 80;
          const maxPointsAtRisk = riskBudget / (volumeStep * pointValueUsdForSymbol);
          const allowableCompressionFactor = signal.symbol === "XAGUSD" ? 4.50 : (signal.confidence || 0) >= 90 ? 2.50 : 1.75;

          if (isLimitOrder && isHighConfidence && maxPointsAtRisk > 0 && pointsAtRisk <= maxPointsAtRisk * allowableCompressionFactor) {
            const isLong = signal.side === "LONG" || signal.side === "BUY";
            const optimizedEntryPrice = isLong
              ? Number((stopLoss + maxPointsAtRisk).toFixed(5))
              : Number((stopLoss - maxPointsAtRisk).toFixed(5));

            console.log(`[Smart Order Sizing] Fine-Tuning ${signal.symbol} Limit Entry: Refined entry closer to SL ($${entryPrice} → $${optimizedEntryPrice}) to fit the $${riskBudget.toFixed(2)} risk budget at the minimum lot. Compression ratio: ${(pointsAtRisk / maxPointsAtRisk).toFixed(2)}x.`);

            scaledEntry.price = optimizedEntryPrice;
            defaultEntryPrice = optimizedEntryPrice;
            riskAmount = maxPointsAtRisk * volumeStep * pointValueUsdForSymbol;
            volume = volumeStep;

            // Record the account's entry beside the signal's; the published entry is never changed
            // by an account's size (signal/trade separation, 27 Dec 2026).
            if (signal.entry_plan_json) {
              signal.entry_plan_json.executed_price = optimizedEntryPrice;
              await supabase.from("trade_opportunities").update({
                entry_plan_json: signal.entry_plan_json,
              }).eq("id", signal.id);
            }
          } else {
            block(sized.reason);
            blockedByRiskManager = true;
            continue;
          }
        }

        // --- PORTFOLIO OPEN RISK CAP (E4): open + pending legs + this trade <= 6% of equity ---
        const userOpen = sumOpenRisk(activeLegs, { userId: user.user_id }) + (allocatedByUser.get(user.user_id) ?? 0);
        const userCap = openRiskCheck(userOpen, riskAmount, userCapital);
        if (!userCap.ok) { block(userCap.reason); blockedByRiskManager = true; continue; }
        if (isLiveUser) {
          // The broker account carries every live leg, whoever it belongs to.
          const liveOpen = sumOpenRisk(activeLegs, { liveOnly: true }) + allocatedLive;
          const accountCap = openRiskCheck(liveOpen, riskAmount, liveEquity as number);
          if (!accountCap.ok) { block(`broker account ${accountCap.reason}`); blockedByRiskManager = true; continue; }
          allocatedLive += riskAmount;
        }
        allocatedByUser.set(user.user_id, (allocatedByUser.get(user.user_id) ?? 0) + riskAmount);

        // Only send to Master Broker if auto-execution is on for the user and they aren't paper trading, OR if manual operator execution
        if ((user.auto_trade_enabled && user.is_live_execution_enabled) || isManual) {
          totalMasterVolume += volume;
        }

        userAllocations.push({
          user_id: user.user_id,
          volume,
          risk_amount: riskAmount,
          is_recovery_mode: isRecoveryMode,
          // Real orders need live execution switched on, even for manual trades.
          is_live: isLiveUser,
          sync_trailing_stops: Boolean(user.sync_trailing_stops),
        });
      }
    }

    if (totalMasterVolume <= 0) {
      // Every account was blocked. A manual execution is not forced through at the minimum lot any
      // more: that bypassed the risk budget, the breakers and the open-risk cap (E6).
      console.log(`[PAMM Router] Skipping execution. Total Volume: ${totalMasterVolume}.`);
      let rejectReason = `Execution Skipped: No volume allocated (Circuit Breaker / Max Drawdown reached for all users).`;
      if (blockedByRiskManager) {
        rejectReason = `Execution Skipped: No volume allocated (risk budget or open-risk cap reached for all users).`;
      }
      // Signal/trade separation (27 Dec 2026): every block here is about an account (size, risk
      // budget, open risk, drawdown), not the signal. The signal stays APPROVED and published; only
      // the trade is skipped, with the reason recorded on the signal and in the audit log.
      return await skipExecution(supabase, signal, rejectReason, blockReasons);
    }

    // The stop actually sent is the R basis for the position manager (E1). Persist it before routing.
    {
      const updatedStopJson = { ...(signal.stop_plan_json || {}), stop: stopLoss, stop_price: stopLoss, executed_stop: stopLoss };
      const { error: stopErr } = await supabase.from("trade_opportunities").update({ stop_plan_json: updatedStopJson }).eq("id", signal.id);
      if (stopErr) console.error(`[PAMM Router] Could not record executed stop for ${signal.id}: ${stopErr.message}`);
      signal.stop_plan_json = updatedStopJson;
    }

    // --- EXECUTION ROUTING (EXECUTION_PROVIDER: metaapi or vps) ---
    const riskDistance = Math.abs(defaultEntryPrice - stopLoss);
    
    // Enforce strict 1.0R hardcoded cashout on TP1 for early profit taking
    const isLongForQuickExit = signal.side === "LONG" || signal.side === "BUY";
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

    // --- DISTRIBUTE VIRTUAL LEDGER ENTRIES TO USERS ---
    const viaMetaApi = EXECUTION_PROVIDER === "metaapi";
    const metaApiOrders: OrderInput[] = [];
    const insertLeg = async (alloc: any, volume: number, riskUsd: number, tradeType: string) => {
      const id = crypto.randomUUID();
      const sendNow = viaMetaApi && alloc.is_live;
      const { error } = await supabase.from("user_trades").insert({
        id,
        user_id: alloc.user_id,
        opportunity_id: signal.id,
        symbol: signal.symbol,
        side: signal.side,
        volume,
        risk_amount: riskUsd,
        status: newTradeStatus(EXECUTION_PROVIDER, alloc.is_live),
        trade_type: tradeType,
      });
      if (error) {
        // Never send an order that has no row to track it.
        console.error(`[PAMM Router] Could not create ${tradeType} trade for ${signal.symbol}: ${error.message}`);
        return;
      }
      if (sendNow) {
        metaApiOrders.push({
          tradeId: id,
          symbol: signal.symbol,
          side: signal.side,
          volume,
          tradeType,
          entryPlan: { ...signal.entry_plan_json, price: defaultEntryPrice },
          stopPlan: { ...signal.stop_plan_json, stop: stopLoss },
          takeProfit: signal.take_profit_json,
          syncTrailingStops: alloc.sync_trailing_stops,
        });
      }
    };
    for (const alloc of userAllocations) {
        let legAVolume = alloc.volume;
        let legBVolume = 0;

        if (allowRunnerLeg && alloc.volume >= volumeStep * 2) {
          // Asymmetric Profit Banking (Global Best Practice): 70% to Leg A (Quick Exit / Swing), 30% to Leg B (Runner)
          legAVolume = Math.round((alloc.volume * 0.70) / volumeStep) * volumeStep;
          if (legAVolume < volumeStep) legAVolume = alloc.volume;
          legBVolume = Number((alloc.volume - legAVolume).toFixed(2));
          
          if (legBVolume < volumeStep) {
            legAVolume = alloc.volume;
            legBVolume = 0;
          } else if (legAVolume < legBVolume) {
            // Guarantee Leg A (profit banking) is always >= Leg B (runner)
            const temp = legAVolume;
            legAVolume = legBVolume;
            legBVolume = temp;
          }
        }

        const legARisk = alloc.volume > 0 ? Number(((alloc.risk_amount * legAVolume) / alloc.volume).toFixed(2)) : alloc.risk_amount;
        const legBRisk = alloc.volume > 0 && legBVolume > 0 ? Number(((alloc.risk_amount * legBVolume) / alloc.volume).toFixed(2)) : 0;

        // Leg A (Quick Exit / Swing)
        const isSwingLeg = signal.source === "agent-swing" || signal.source_agent === "agent-swing" || ["4h", "1d"].includes(signal.timeframe?.toLowerCase());
        await insertLeg(alloc, legAVolume, legARisk, isSwingLeg ? "SWING" : "QUICK_EXIT");

        // Leg B (Runner)
        // Note: Trailing stop logic for RUNNER will be managed by position manager once OPEN.
        if (allowRunnerLeg && legBVolume >= volumeStep) {
          await insertLeg(alloc, legBVolume, legBRisk, "RUNNER");
        }
    }

    const accepted = metaApiOrders.length > 0 ? await sendToMetaApi(supabase, metaApiOrders) : [];
    const filled = accepted.filter(Boolean).length;
    const allFailed = metaApiOrders.length > 0 && filled === 0;
    const anyLive = userAllocations.some((a: any) => a.is_live);
    const note = !anyLive
      ? "Paper trades only: no account has live execution enabled."
      : !viaMetaApi
      ? "Trade allocations generated and queued for VPS execution. Waiting for MT5 EA pickup..."
      : `MetaApi: ${filled} of ${metaApiOrders.length} order(s) accepted by the broker.`;

    const summaryAddition = probNote ? `\n\n[Execution Desk] ${probNote}` : "";
    await supabase.from("trade_opportunities").update({
      status: allFailed ? "REJECTED" : "ACTIVE",
      ai_summary: signal.ai_summary + summaryAddition + `\n\n[Execution Desk] ${note}`,
      ...(allFailed ? { ai_risks: note, closed_at: new Date().toISOString() } : {}),
    }).eq("id", signal.id);

    return new Response(JSON.stringify({ success: !allFailed, message: viaMetaApi || !anyLive ? note : "Queued for VPS" }), { status: 200, headers: { "Content-Type": "application/json" } });
  } catch (error: any) {
    return new Response(`Error: ${error.message}`, { status: 500 });
  }
});
