import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "npm:@supabase/supabase-js@2.108.2";
import { getLlmProvider } from "../../../packages/core/llm/index.ts";
import { parseExecutionProvider } from "../../../packages/execution/metaapi-orders.ts";
import { safeEqual } from "../../../packages/core/auth.ts";
import {
  analystGapIssue, isDailyDigestRun, pipelineStarvation, telegramWebhookIssue,
  undeliveredSignals, unconfirmedSignupsIssue, type WebhookInfo,
} from "../../../packages/core/health-checks.ts";

/**
 * ╔══════════════════════════════════════════════════════════════════════════╗
 * ║           AGENT SRE — Autonomous Site Reliability Engineering            ║
 * ║  Scheduled via pg_cron (Hourly at :15).                                 ║
 * ╚══════════════════════════════════════════════════════════════════════════╝
 *
 * Autonomously audits system telemetry, detects pipeline anomalies/crashes,
 * executes self-healing database reconciliations, dispatches Telegram alerts
 * on critical incidents, and logs audit heartbeats.
 */

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const CRON_SECRET = Deno.env.get("CRON_SECRET") ?? "";
const TG_TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
const TG_CHAT = Deno.env.get("TELEGRAM_CHAT_ID") ?? "";

async function notifyTelegram(htmlText: string) {
  if (!TG_TOKEN || !TG_CHAT) return;
  try {
    const url = `https://api.telegram.org/bot${TG_TOKEN}/sendMessage`;
    await fetch(url, {
      signal: AbortSignal.timeout(10_000),
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: TG_CHAT,
        text: htmlText,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
    });
  } catch (e) {
    console.error("[Agent SRE] Telegram dispatch failed:", e);
  }
}

async function insertAudit(supabase: any, entry: { action: string; entity_type?: string; entity_id?: string; payload_json?: Record<string, any> }) {
  try {
    const { data: last } = await supabase
      .from("audit_log")
      .select("hash")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    const prevHash = last?.hash ?? "";
    const data = new TextEncoder().encode(prevHash + JSON.stringify(entry));
    const buf = await crypto.subtle.digest("SHA-256", data);
    const hash = Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");

    const record: any = {
      actor_type: "SYSTEM",
      action: entry.action,
      entity_type: entry.entity_type || "system",
      payload_json: entry.payload_json || {},
      hash,
    };
    if (entry.entity_id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(entry.entity_id)) {
      record.entity_id = entry.entity_id;
    }

    const { error: insErr } = await supabase.from("audit_log").insert(record);
    if (insErr) {
      console.error("[Agent SRE] Failed to insert audit log:", insErr);
    }
  } catch (err) {
    console.error("[Agent SRE] Failed to insert audit log:", err);
  }
}

serve(async (req) => {
  try {
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
      return new Response(JSON.stringify({ error: "Missing Supabase configuration" }), { status: 500 });
    }

    const authHeader = req.headers.get("Authorization");
    const cronSecretHeader = req.headers.get("x-cron-secret");
    const isAuthorized =
      (await safeEqual(authHeader, `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`)) ||
      Boolean(cronSecretHeader && CRON_SECRET && await safeEqual(cronSecretHeader, CRON_SECRET));

    if (!isAuthorized) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { "Content-Type": "application/json" } });
    }

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { db: { schema: 'invest' } });
    let payload: any = {};
    try {
      const text = await req.text();
      if (text && text.trim().length > 0) {
        payload = JSON.parse(text);
      }
    } catch (_) {}

    // --- GLOBAL ABORT EMERGENCY CIRCUIT BREAKER ---
    if (payload.action === "GLOBAL_ABORT") {
      console.log("🚨 [Agent SRE] GLOBAL_ABORT Triggered!");
      await supabase.from("system_settings").update({ value: "false" }).eq("key", "auto_trading_enabled");
      await supabase.from("user_risk_settings").update({ auto_trade_enabled: false }).neq("user_id", "dummy");
      const tgMessage = `🚨 <b>BLACK SWAN / GLOBAL ABORT TRIGGERED</b> 🚨\n\nAuto-trading has been <b>PAUSED</b> globally across all PAMM accounts.\n\n⚠️ <i>Manual Assessment Required:</i> Administrator must log in and manually assess/close all active exposure!`;
      await notifyTelegram(tgMessage);
      await insertAudit(supabase, {
        action: "KILL_SWITCH_TRIGGERED",
        payload_json: { reason: "External GLOBAL_ABORT payload received by agent-sre" }
      });
      return new Response(JSON.stringify({ status: "success", message: "Global abort triggered. Auto-trading paused." }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }

    const now = new Date();
    const oneHourAgoIso = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const issues: string[] = [];
    const autoRemediations: string[] = [];

    // ─────────────────────────────────────────────────────────────
    // PROBE 1: Background Cron Failures (check_cron_failures RPC)
    // ─────────────────────────────────────────────────────────────
    let cronFailuresCount = 0;
    const { data: cronFailures, error: cronRpcError } = await supabase.rpc("check_cron_failures");
    if (cronRpcError) {
      issues.push(`⚠️ <b>Cron Health RPC Error:</b> ${cronRpcError.message}`);
    } else if (cronFailures && cronFailures.length > 0) {
      cronFailuresCount = cronFailures.length;
      const grouped: Record<string, number> = {};
      let sampleMsg = "";
      for (const cf of cronFailures) {
        grouped[cf.jobname] = (grouped[cf.jobname] || 0) + 1;
        if (!sampleMsg) sampleMsg = cf.return_message;
      }
      const desc = Object.entries(grouped).map(([j, c]) => `• <code>${j}</code>: ${c} failures`).join("\n");
      issues.push(`🚨 <b>Cron Jobs Failed (${cronFailuresCount} in last hour):</b>\n${desc}\n<i>Sample:</i> <code>${(sampleMsg || "").slice(0, 200)}</code>`);
    }

    // ─────────────────────────────────────────────────────────────
    // PROBE 2: Database Webhook & HTTP Response Errors
    // ─────────────────────────────────────────────────────────────
    const { data: httpErrors, error: httpFetchError } = await supabase.rpc("check_http_response_errors");

    if (!httpFetchError && httpErrors && httpErrors.length > 0) {
      const networkOrStatusErrors = httpErrors.filter((e: any) => e.error_msg || (e.status_code && e.status_code >= 400));
      const contentSystemErrors = httpErrors.filter((e: any) => {
        const c = String(e.content || "");
        return /System Error/i.test(c) || /ReferenceError/i.test(c) || /TypeError/i.test(c);
      });

      if (networkOrStatusErrors.length > 0) {
        issues.push(`⚠️ <b>HTTP / Webhook Errors (${networkOrStatusErrors.length} in last hour):</b> Status ${networkOrStatusErrors[0].status_code || "ERR"}: ${networkOrStatusErrors[0].error_msg || "HTTP Error"}`);
      }
      if (contentSystemErrors.length > 0) {
        issues.push(`🚨 <b>Unhandled System Errors in Responses (${contentSystemErrors.length} in last hour):</b> Response contains Reference/Type error.`);
      }
    }

    // Probe 2C: Database Trigger & Vault Webhook Secret Synchronization Check
    try {
      const { data: vaultHealth, error: vaultRpcError } = await supabase.rpc("check_vault_secrets_health");
      if (!vaultRpcError && vaultHealth && vaultHealth.is_desynced) {
        issues.push(`⚠️ <b>Webhook Secret Desync:</b> ${vaultHealth.message}`);
      }
    } catch (_) { /* non-blocking */ }

    // ─────────────────────────────────────────────────────────────
    // PROBE 3: Edge Function Agent Crashes & Critical Errors
    // ─────────────────────────────────────────────────────────────
    const { data: agentCrashes, error: crashError } = await supabase
      .from("audit_log")
      .select("id, action, payload_json, created_at")
      .or("action.eq.AGENT_CRASH,action.eq.TELEGRAM_BROADCAST_FAILURE,action.ilike.%CRASH%,action.ilike.%FATAL_ERROR%")
      .gte("created_at", oneHourAgoIso);

    if (!crashError && agentCrashes && agentCrashes.length > 0) {
      const crashActions = Array.from(new Set(agentCrashes.map((c: any) => c.action))).join(", ");
      issues.push(`🚨 <b>Agent & Broadcast Failures (${agentCrashes.length} in last hour):</b> ${crashActions}.`);
    }

    // ─────────────────────────────────────────────────────────────
    // PROBE 4: Pipeline Integrity & Autonomous Self-Healing
    // ─────────────────────────────────────────────────────────────

    // 4A. Orphaned PUBLISHED Signals (> 5 mins)
    const fiveMinsAgoIso = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    const { data: orphanedPublished } = await supabase
      .from("trade_opportunities")
      .select("id, symbol, side, created_at")
      .eq("status", "PUBLISHED")
      .lte("created_at", fiveMinsAgoIso);

    if (orphanedPublished && orphanedPublished.length > 0) {
      issues.push(`⚠️ <b>Orphaned PUBLISHED Signals:</b> ${orphanedPublished.length} signals stuck in evaluation.`);
    }

    // 4B. Orphaned APPROVED Signals (Missing user_trades > 5 mins)
    // In signal-only mode (no account trades live) a signal never gets user_trades
    // legs. It is not orphaned: it stays APPROVED so resolve-outcomes can score it
    // over its own horizon, and paying members keep seeing it as active.
    const { count: liveAccounts } = await supabase
      .from("user_risk_settings")
      .select("user_id", { count: "exact", head: true })
      .eq("is_live_execution_enabled", true);
    const { data: autoTradingSetting } = await supabase
      .from("system_settings").select("value").eq("key", "auto_trading_enabled").maybeSingle();
    const signalOnlyMode = (liveAccounts ?? 0) === 0 || String(autoTradingSetting?.value ?? "false") !== "true";
    const { data: approvedOpps } = await supabase
      .from("trade_opportunities")
      .select("id, symbol, side, created_at, ai_risks, ai_summary")
      .eq("status", "APPROVED")
      .lte("created_at", fiveMinsAgoIso);

    if (approvedOpps && approvedOpps.length > 0) {
      for (const opp of approvedOpps) {
        const { data: legs } = await supabase.from("user_trades").select("id").eq("opportunity_id", opp.id);
        if (!legs || legs.length === 0) {
          // If execution was skipped or blocked by risk manager, or stale > 1h, auto-reconcile
          const isSkipped = (opp.ai_risks && (opp.ai_risks.includes("Execution Skipped") || opp.ai_risks.includes("Rejected by Execution Desk") || opp.ai_risks.includes("REJECTED"))) ||
                            (opp.ai_summary && (opp.ai_summary.includes("[Execution Desk] Execution Skipped") || opp.ai_summary.includes("Rejected by Execution Desk")));
          const isStale = !signalOnlyMode && opp.created_at <= oneHourAgoIso;
          if (signalOnlyMode && !isSkipped) continue;
          if (isSkipped || isStale) {
            const finalStatus = isSkipped ? "REJECTED" : "EXPIRED";
            const reason = isSkipped ? (opp.ai_risks || "Execution Skipped by Desk") : "Aged APPROVED signal expired with 0 trades after 1h";
            await supabase.from("trade_opportunities").update({
              status: finalStatus,
              ai_risks: opp.ai_risks || reason,
              closed_at: now.toISOString(),
            }).eq("id", opp.id);
            autoRemediations.push(`Reconciled orphaned APPROVED opportunity ${opp.symbol} (${opp.id}) to ${finalStatus} (${reason})`);
          } else {
            issues.push(`⚠️ <b>Orphaned APPROVED Signal:</b> ${opp.symbol} (${opp.id}) has no user_trades legs.`);
          }
        }
      }
    }

    // 4B-2. Auto-Healing: Stale PENDING_APPROVAL Signals (> 24 hours without manual review)
    const twentyFourHoursAgoIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { data: stalePendingApproval } = await supabase
      .from("trade_opportunities")
      .select("id, symbol, side, created_at")
      .eq("status", "PENDING_APPROVAL")
      .lte("created_at", twentyFourHoursAgoIso);

    if (stalePendingApproval && stalePendingApproval.length > 0) {
      for (const po of stalePendingApproval) {
        await supabase.from("trade_opportunities").update({
          status: "EXPIRED",
          r_multiple: 0,
          ai_risks: "Aged PENDING_APPROVAL signal expired after 24h without manual review (agent-sre)",
          closed_at: now.toISOString(),
        }).eq("id", po.id);
        autoRemediations.push(`Expired stale PENDING_APPROVAL signal ${po.symbol} (${po.id}) older than 24h`);
      }
    }

    // 4C. Auto-Healing: Desynced Closed Trades (status = 'OPEN' with profit_usd IS NOT NULL)
    const { data: desyncedTrades } = await supabase
      .from("user_trades")
      .select("id, symbol, profit_usd")
      .eq("status", "OPEN")
      .not("profit_usd", "is", null);

    if (desyncedTrades && desyncedTrades.length > 0) {
      for (const dt of desyncedTrades) {
        const targetStatus = Number(dt.profit_usd) > 0 ? "WON" : "LOST";
        await supabase.from("user_trades").update({ status: targetStatus }).eq("id", dt.id);
        autoRemediations.push(`Reconciled desynced trade ${dt.symbol} (${dt.id}) to ${targetStatus} ($${dt.profit_usd})`);
      }
    }

    // 4D. Auto-Healing: Stale Unfilled Orders (> 48h old with open_price IS NULL)
    const fortyEightHoursAgoIso = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
    const { data: staleUnfilled } = await supabase
      .from("user_trades")
      .select("id, symbol, side, opportunity_id, created_at")
      .in("status", ["OPEN", "PENDING", "VPS_PENDING"])
      .is("open_price", null)
      .lte("created_at", fortyEightHoursAgoIso);

    if (staleUnfilled && staleUnfilled.length > 0) {
      for (const su of staleUnfilled) {
        await supabase.from("user_trades").update({
          status: "CLOSED",
          profit_usd: 0.0,
          error_message: "Order cancelled (Stale unfilled pending order > 48h by agent-sre)",
          closed_at: now.toISOString()
        }).eq("id", su.id);

        if (su.opportunity_id) {
          await supabase.from("trade_opportunities").update({
            status: "EXPIRED",
            r_multiple: 0,
            closed_at: now.toISOString()
          }).eq("id", su.opportunity_id).in("status", ["ACTIVE", "APPROVED"]);
        }
        autoRemediations.push(`Cancelled stale unfilled order ${su.symbol} ${su.side} (${su.id})`);
      }
    }

    // 4E. Auto-Healing: Unreconciled Completed Opportunities (ACTIVE with 0 remaining open trades)
    const { data: activeOpps } = await supabase
      .from("trade_opportunities")
      .select("id, symbol, created_at")
      .in("status", ["ACTIVE", "APPROVED"]);

    if (activeOpps && activeOpps.length > 0) {
      for (const opp of activeOpps) {
        const { data: openLegs } = await supabase
          .from("user_trades")
          .select("id")
          .eq("opportunity_id", opp.id)
          .in("status", ["OPEN", "PENDING", "VPS_PENDING", "VPS_PROCESSING"]);

        if (!openLegs || openLegs.length === 0) {
          const { data: allLegs } = await supabase
            .from("user_trades")
            .select("id, status, profit_usd, risk_amount")
            .eq("opportunity_id", opp.id);

          if (!allLegs || allLegs.length === 0) {
            if (opp.created_at <= twentyFourHoursAgoIso) {
              await supabase.from("trade_opportunities").update({
                status: "EXPIRED",
                r_multiple: 0,
                closed_at: now.toISOString()
              }).eq("id", opp.id);
              autoRemediations.push(`Expired completed opportunity ${opp.symbol} (${opp.id}) with 0 trades created`);
            }
          } else {
            const totalNetProfit = allLegs.reduce((acc: number, l: any) => acc + (Number(l.profit_usd) || 0), 0);
            const totalRisk = allLegs.reduce((acc: number, l: any) => acc + (Number(l.risk_amount) || 0), 0);
            const oppOutcome = totalNetProfit > 0 ? "WON" : (totalNetProfit < 0 ? "LOST" : "EXPIRED");
            const rMultiple = totalRisk > 0 ? Number((totalNetProfit / totalRisk).toFixed(2)) : (totalNetProfit > 0 ? 1.0 : (totalNetProfit < 0 ? -1.0 : 0));

            await supabase.from("trade_opportunities").update({
              status: oppOutcome,
              r_multiple: rMultiple,
              closed_at: now.toISOString()
            }).eq("id", opp.id);
            autoRemediations.push(`Reconciled completed opportunity ${opp.symbol} (${opp.id}) to ${oppOutcome} (Net: $${totalNetProfit.toFixed(2)}, R: ${rMultiple}R)`);
          }
        }
      }
    }

    // 4F. Broker Execution Failures in Last Hour (MT5 Codes 10013, 10014, 10015, 10016, 10018, 10019, 10044)
    const { data: recentFailedTrades } = await supabase
      .from("user_trades")
      .select("id, symbol, side, opportunity_id, error_message, created_at")
      .eq("status", "FAILED")
      .gte("created_at", oneHourAgoIso);

    const formatExecutionError = (errMsg: string | null) => {
      if (!errMsg) return "Unknown broker error";
      if (errMsg.startsWith("SPREAD_TOO_WIDE")) {
        const spreadVal = errMsg.split(":")[1] || "";
        return `Pre-Flight Spread Guard Rejection (Live spread ${spreadVal} points exceeded max tolerance — rollover or low liquidity)`;
      }
      if (errMsg.includes("VOLATILITY_SPIKE")) return "Pre-Flight Volatility Spike Guard (Excessive short-term ATR expansion)";
      if (errMsg.includes("NEWS_BLOCKED")) return "Pre-Flight News Blackout Guard (High-impact macroeconomic event window active)";
      if (errMsg.includes("MARGIN_LEVEL_BELOW_300")) return "Pre-Flight Margin Level Guard (Account margin level < 300% — execution blocked to prevent broker margin call)";
      if (errMsg.includes("INSUFFICIENT_FREE_MARGIN_BUFFER")) return "Pre-Flight Free Margin Guard (Required margin exceeds 50% of available free margin buffer)";
      if (errMsg.includes("10013")) return "Code:10013 (Invalid Request / Unmapped Symbol Alias — verify broker symbol e.g. SPX500->US500, NAS100->USTEC)";
      if (errMsg.includes("10014")) return "Code:10014 (Invalid Volume / Lot Step)";
      if (errMsg.includes("10015")) return "Code:10015 (Invalid Price / Slipped Breakout Entry)";
      if (errMsg.includes("10016")) return "Code:10016 (Invalid Stops / TP Direction Mismatch)";
      if (errMsg.includes("10018")) return "Code:10018 (Market Closed / Session Inactive)";
      if (errMsg.includes("10019")) return "Code:10019 (Insufficient Free Margin)";
      if (errMsg.includes("10044")) return "Code:10044 (Close Only / Symbol Trading Restricted or Alias Suffix Required — verify account permissions or symbol suffix e.g. NVDA_m/NVDAm)";
      return errMsg;
    };

    if (recentFailedTrades && recentFailedTrades.length > 0) {
      const sample = recentFailedTrades[0];
      const errorDesc = formatExecutionError(sample.error_message);
      issues.push(`🚨 <b>Broker Execution Errors (${recentFailedTrades.length} in last hour):</b> ${sample.symbol} ${sample.side} failed with <code>${errorDesc}</code>.`);
    }

    // Auto-reconcile parent opportunities stuck in APPROVED or ACTIVE for any failed trades in last 24h
    const { data: allRecentFailedTrades } = await supabase
      .from("user_trades")
      .select("id, symbol, side, opportunity_id, error_message, created_at")
      .eq("status", "FAILED")
      .gte("created_at", twentyFourHoursAgoIso);

    if (allRecentFailedTrades && allRecentFailedTrades.length > 0) {
      for (const ft of allRecentFailedTrades) {
        if (ft.opportunity_id) {
          const { data: opp } = await supabase
            .from("trade_opportunities")
            .select("id, status, ai_summary")
            .eq("id", ft.opportunity_id)
            .in("status", ["APPROVED", "ACTIVE"])
            .maybeSingle();

          if (opp) {
            // Only reject when no leg of this signal is live. Rejecting fires AUTO_EJECT,
            // which would close every other user's open position on the same signal.
            const { count: liveLegs } = await supabase
              .from("user_trades")
              .select("id", { count: "exact", head: true })
              .eq("opportunity_id", opp.id)
              .in("status", ["OPEN", "PENDING", "PROCESSING", "VPS_PENDING", "VPS_PROCESSING"]);
            if ((liveLegs ?? 0) > 0) continue;

            const specificReason = formatExecutionError(ft.error_message);
            const failReason = `Broker Execution Failed: ${specificReason}`;
            await supabase.from("trade_opportunities").update({
              status: "REJECTED",
              ai_risks: failReason,
              ai_summary: `${opp.ai_summary || ""}\n\n[Agent SRE Auto-Healing] ${failReason}`.trim(),
              closed_at: now.toISOString(),
            }).eq("id", opp.id);
            autoRemediations.push(`Marked failed opportunity ${ft.symbol} (${opp.id}) as REJECTED due to ${failReason}`);
          }
        }
      }
    }

    // 4G. Auto-Healing: Backfill Missing open_price on Live OPEN Positions
    const { data: openTradesWithoutPrice } = await supabase
      .from("user_trades")
      .select("id, symbol, side, opportunity_id, meta_api_order_id, trade_opportunities(entry_plan_json)")
      .eq("status", "OPEN")
      .is("open_price", null)
      .not("meta_api_order_id", "is", null);

    if (openTradesWithoutPrice && openTradesWithoutPrice.length > 0) {
      for (const op of openTradesWithoutPrice) {
        const plannedPrice = (op as any).trade_opportunities?.entry_plan_json?.price ||
                             (op as any).trade_opportunities?.entry_plan_json?.entry_price;
        if (plannedPrice && Number(plannedPrice) > 0) {
          await supabase.from("user_trades").update({ open_price: Number(plannedPrice) }).eq("id", op.id);
          autoRemediations.push(`Backfilled missing open_price for active trade ${op.symbol} (${op.id}) to planned entry ${plannedPrice}`);
        }
      }
    }

    // 4H. Auto-Healing: Desynced Trade Opportunity Status (Prematurely EXPIRED/REJECTED with live OPEN trades)
    const { data: liveOpenTrades } = await supabase
      .from("user_trades")
      .select("id, opportunity_id, symbol, status")
      .in("status", ["OPEN", "PENDING", "VPS_PENDING", "VPS_PROCESSING"])
      .not("opportunity_id", "is", null);

    if (liveOpenTrades && liveOpenTrades.length > 0) {
      const oppIdsWithLiveTrades = Array.from(new Set(liveOpenTrades.map((t: any) => t.opportunity_id).filter(Boolean)));
      if (oppIdsWithLiveTrades.length > 0) {
        const { data: desyncedOpps } = await supabase
          .from("trade_opportunities")
          .select("id, symbol, status")
          .in("id", oppIdsWithLiveTrades)
          .in("status", ["EXPIRED", "REJECTED", "CLOSED", "CANCELLED"]);

        if (desyncedOpps && desyncedOpps.length > 0) {
          for (const dOpp of desyncedOpps) {
            await supabase
              .from("trade_opportunities")
              .update({
                status: "ACTIVE",
                closed_at: null,
                ai_risks: "Managed by AI Risk Officer",
              })
              .eq("id", dOpp.id);
            autoRemediations.push(`Reconciled desynced opportunity ${dOpp.symbol} (${dOpp.id}) from ${dOpp.status} to ACTIVE (found live open trades in user_trades)`);
          }
        }
      }
    }

    // 4I. Concurrent Symbol Stacking & Margin Exposure Audit
    const { data: openTradesBySymbol } = await supabase
      .from("user_trades")
      .select("symbol, volume, status, opportunity_id")
      .in("status", ["OPEN", "PENDING", "VPS_PENDING", "VPS_PROCESSING"]);

    if (openTradesBySymbol && openTradesBySymbol.length > 0) {
      const symCounts: Record<string, { count: number; totalVol: number; opps: Set<string> }> = {};
      for (const t of openTradesBySymbol) {
        if (!symCounts[t.symbol]) {
          symCounts[t.symbol] = { count: 0, totalVol: 0, opps: new Set() };
        }
        symCounts[t.symbol].count++;
        symCounts[t.symbol].totalVol += Number(t.volume || 0);
        if (t.opportunity_id) symCounts[t.symbol].opps.add(t.opportunity_id);
      }

      for (const [sym, data] of Object.entries(symCounts)) {
        if (data.opps.size > 2) {
          issues.push(`⚠️ <b>High Symbol Exposure Stacking:</b> ${sym} has ${data.opps.size} distinct active opportunities (${data.count} legs, total ${data.totalVol.toFixed(2)} lots).`);
        }
      }

      // Correlated US Equity Basket Exposure Guard (Section 2P & 2N)
      const equityBasket = new Set(["AAPL", "TSLA", "NVDA", "AMZN", "MSFT", "META", "GOOGL"]);
      let equityBasketOpps = 0;
      let equityBasketLots = 0;
      for (const [sym, data] of Object.entries(symCounts)) {
        if (equityBasket.has(sym)) {
          equityBasketOpps += data.opps.size;
          equityBasketLots += data.totalVol;
        }
      }
      if (equityBasketOpps > 3) {
        issues.push(`⚠️ <b>High Correlated Equity Basket Exposure:</b> ${equityBasketOpps} active opportunities across US Tech Equities (${equityBasketLots.toFixed(2)} lots).`);
      }
    }

    // 4J. Committed Portfolio Heat & Margin Saturation Audit (Pillar 1)
    let totalCommittedHeatUsd = 0;
    let maxHeatBudgetUsd = 0;
    let heatUtilizationPct = 0;
    let masterCapital = 0;

    const { data: masterAccountRisk } = await supabase
      .from("user_risk_settings")
      .select("portfolio_capital, max_portfolio_heat_pct")
      .eq("is_master_account", true)
      .maybeSingle();

    if (masterAccountRisk) {
      masterCapital = Number(masterAccountRisk.portfolio_capital || 0);
      const heatPct = Number(masterAccountRisk.max_portfolio_heat_pct || 0.08);
      maxHeatBudgetUsd = masterCapital * Math.min(heatPct, 0.08);

      const { data: activeHeatTrades } = await supabase
        .from("user_trades")
        .select("risk_amount, symbol, status")
        .in("status", ["OPEN", "PENDING", "VPS_PENDING", "VPS_PROCESSING"]);

      if (activeHeatTrades && activeHeatTrades.length > 0) {
        totalCommittedHeatUsd = activeHeatTrades.reduce(
          (acc: number, t: any) => acc + (Number(t.risk_amount) || 0),
          0
        );
      }

      if (maxHeatBudgetUsd > 0) {
        heatUtilizationPct = Number(((totalCommittedHeatUsd / maxHeatBudgetUsd) * 100).toFixed(1));
      }

      if (heatUtilizationPct >= 100.0) {
        issues.push(
          `⚠️ <b>Portfolio Heat Cap Saturated (${heatUtilizationPct}%):</b> Active committed risk is $${totalCommittedHeatUsd.toFixed(2)} vs max heat budget $${maxHeatBudgetUsd.toFixed(2)} (${((maxHeatBudgetUsd / (masterCapital || 1)) * 100).toFixed(0)}% of $${masterCapital.toFixed(0)}). Pre-AI guard will throttle new setups until positions close.`
        );
      }
    }

    // 4K. Pending Approval Opportunities Backlog Audit & Live Conflict Guard
    const { data: activeLiveTrades } = await supabase
      .from("user_trades")
      .select("symbol, side, status")
      .in("status", ["OPEN", "PENDING", "VPS_PENDING", "VPS_PROCESSING"]);

    let pendingApprovalCount = 0;
    const { data: pendingApprovalOpps } = await supabase
      .from("trade_opportunities")
      .select("id, symbol, side, created_at")
      .eq("status", "PENDING_APPROVAL")
      .order("created_at", { ascending: false });

    if (pendingApprovalOpps && pendingApprovalOpps.length > 0) {
      pendingApprovalCount = pendingApprovalOpps.length;

      const activePositionsBySymbol: Record<string, string[]> = {};
      if (activeLiveTrades && activeLiveTrades.length > 0) {
        for (const lt of activeLiveTrades) {
          if (!activePositionsBySymbol[lt.symbol]) activePositionsBySymbol[lt.symbol] = [];
          activePositionsBySymbol[lt.symbol].push(lt.side);
        }
      }

      // 4K-1: Auto-reconcile PENDING_APPROVAL setups that directly OPPOSE live open positions
      const activeOppsRemaining: any[] = [];
      for (const po of pendingApprovalOpps) {
        const liveSides = activePositionsBySymbol[po.symbol];
        if (liveSides && liveSides.some((s) => s !== po.side)) {
          const reason = `Auto-rejected by Agent SRE: Opposes active ${liveSides.join("/")} live position on ${po.symbol}`;
          await supabase.from("trade_opportunities").update({
            status: "REJECTED",
            ai_risks: reason,
            closed_at: now.toISOString(),
          }).eq("id", po.id);
          autoRemediations.push(`Auto-rejected conflicting PENDING_APPROVAL setup ${po.symbol} ${po.side} (${po.id}) against active live positions`);
          pendingApprovalCount--;
        } else {
          activeOppsRemaining.push(po);
        }
      }

      // 4K-2: Prune redundant older duplicate setups on the same symbol older than 12h
      const twelveHoursAgoIso = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString();
      const seenSymbols = new Set<string>();
      const prunedOppsRemaining: any[] = [];
      for (const po of activeOppsRemaining) {
        const key = `${po.symbol}_${po.side}`;
        if (seenSymbols.has(key) && po.created_at <= twelveHoursAgoIso) {
          await supabase.from("trade_opportunities").update({
            status: "EXPIRED",
            ai_risks: `Duplicate PENDING_APPROVAL signal pruned (>12h old with fresher setup present by agent-sre)`,
            closed_at: now.toISOString(),
          }).eq("id", po.id);
          autoRemediations.push(`Pruned stale duplicate PENDING_APPROVAL signal ${po.symbol} ${po.side} (${po.id})`);
          pendingApprovalCount--;
        } else {
          seenSymbols.add(key);
          prunedOppsRemaining.push(po);
        }
      }

      // 4K-3: Check for remaining opposing directional conflicts within the queue
      const symbolDirections: Record<string, Set<string>> = {};
      for (const po of prunedOppsRemaining) {
        if (!symbolDirections[po.symbol]) symbolDirections[po.symbol] = new Set();
        symbolDirections[po.symbol].add(po.side);
      }
      const conflictingSymbols = Object.entries(symbolDirections)
        .filter(([_, dirs]) => dirs.size > 1)
        .map(([sym]) => sym);

      if (conflictingSymbols.length > 0) {
        issues.push(
          `⚠️ <b>Conflicting PENDING_APPROVAL Signals:</b> Opposing directions detected in approval queue for: <code>${conflictingSymbols.join(", ")}</code>. Prune or reject stale setups before approval.`
        );
      } else if (pendingApprovalCount > 5) {
        issues.push(
          `ℹ️ <b>Pending Approval Backlog:</b> ${pendingApprovalCount} trade opportunities awaiting manual operator review in queue.`
        );
      }
    }

    // 4L. Stale Trade & Alpha Decay Lifecycle Manager (Section 1Y)
    const { data: liveOpenTradesForDecay } = await supabase
      .from("user_trades")
      .select("id, symbol, side, status, open_price, created_at, meta_api_order_id, opportunity_id, error_message")
      .in("status", ["OPEN", "VPS_PROCESSING"]);

    if (liveOpenTradesForDecay && liveOpenTradesForDecay.length > 0) {
      const nowMs = Date.now();
      for (const lt of liveOpenTradesForDecay) {
        const createdAtMs = lt.created_at ? new Date(lt.created_at).getTime() : nowMs;
        const ageHours = (nowMs - createdAtMs) / (1000 * 60 * 60);

        // Alpha decay rule: If an open position is >48h old and marked "Superseded by fresh AI signal", auto-queue for graceful exit
        const isSuperseded = (lt.error_message || "").includes("Superseded");
        if (isSuperseded && ageHours > 48.0 && lt.meta_api_order_id) {
          await supabase
            .from("user_trades")
            .update({ 
              status: "VPS_CLOSE", 
              error_message: `Alpha Decay: Stale position (${ageHours.toFixed(1)}h old) superseded by fresh signal. Graceful exit queued by SRE.` 
            })
            .eq("id", lt.id);
          autoRemediations.push(`Queued VPS_CLOSE for stale superseded position ${lt.symbol} (Ticket ${lt.meta_api_order_id}, ${ageHours.toFixed(1)}h old)`);
        } else if (ageHours > 120.0) {
          issues.push(`ℹ️ <b>Stale Open Trade Warning:</b> ${lt.symbol} (${lt.side}, Ticket ${lt.meta_api_order_id}) has been floating for ${ageHours.toFixed(1)} hours.`);
        }
      }
    }

    // 4M. Macro Factor (USD) Concentration Monitor
    const USD_FACTOR_WEIGHTS: Record<string, number> = {
      EURUSD: -1, GBPUSD: -1, AUDUSD: -1, NZDUSD: -1,
      XAUUSD: -1, XAGUSD: -1, BTCUSD: -1,
      USDJPY: 1, USDCHF: 1, USDCAD: 1
    };
    if (activeLiveTrades && activeLiveTrades.length > 0) {
      let netUsdCount = 0;
      for (const lt of activeLiveTrades) {
        const w = USD_FACTOR_WEIGHTS[lt.symbol];
        if (w !== undefined) {
          const isL = lt.side === "LONG" || lt.side === "BUY";
          netUsdCount += (isL ? 1 : -1) * w;
        }
      }
      if (Math.abs(netUsdCount) >= 3) {
        const bias = netUsdCount > 0 ? "LONG USD" : "SHORT USD";
        issues.push(`⚠️ <b>High Correlated USD Exposure:</b> Net ${bias} factor concentration across ${Math.abs(netUsdCount)} open currency positions. Monitor for dollar reversal cascade.`);
      }
    }

    // 4N. Auto-Healing: Orphaned VPS_CLOSE Trades (> 24h old without completion)
    const { data: orphanedVpsClose } = await supabase
      .from("user_trades")
      .select("id, symbol, side, opportunity_id, created_at, error_message")
      .eq("status", "VPS_CLOSE")
      .lte("created_at", twentyFourHoursAgoIso);

    if (orphanedVpsClose && orphanedVpsClose.length > 0) {
      for (const ovc of orphanedVpsClose) {
        let shouldFinalize = true;
        if (ovc.opportunity_id) {
          const { data: parentOpp } = await supabase
            .from("trade_opportunities")
            .select("status")
            .eq("id", ovc.opportunity_id)
            .maybeSingle();
          if (parentOpp && (parentOpp.status === "ACTIVE" || parentOpp.status === "APPROVED")) {
            shouldFinalize = false;
          }
        }

        if (shouldFinalize) {
          await supabase.from("user_trades").update({
            status: "CLOSED",
            profit_usd: 0.0,
            closed_at: now.toISOString(),
            error_message: ovc.error_message || "Closed by Agent SRE (Orphaned VPS_CLOSE > 24h)",
          }).eq("id", ovc.id);
          autoRemediations.push(`Reconciled orphaned VPS_CLOSE trade ${ovc.symbol} (${ovc.id}) to CLOSED`);
        }
      }
    }

    // ─────────────────────────────────────────────────────────────
    // PROBE 5: MT5 VPS EA Heartbeat & Connectivity
    // ─────────────────────────────────────────────────────────────
    const usesVps = parseExecutionProvider(Deno.env.get("EXECUTION_PROVIDER")) === "vps";
    let vpsMinsAgo: number | null = null;
    let isVpsAlive = false;
    let { data: vpsRisk } = await supabase
      .from("user_risk_settings")
      .select("vps_last_heartbeat, is_live_execution_enabled")
      .eq("is_master_account", true)
      .maybeSingle();

    if (!vpsRisk?.vps_last_heartbeat) {
      const { data: fallbackRisk } = await supabase
        .from("user_risk_settings")
        .select("vps_last_heartbeat, is_live_execution_enabled")
        .not("vps_last_heartbeat", "is", null)
        .order("vps_last_heartbeat", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (fallbackRisk) vpsRisk = fallbackRisk;
    }

    if (vpsRisk?.vps_last_heartbeat) {
      const hbTime = new Date(vpsRisk.vps_last_heartbeat).getTime();
      vpsMinsAgo = Math.max(0, (Date.now() - hbTime) / 60000);
      isVpsAlive = vpsMinsAgo <= 1.0;
      if (usesVps && vpsMinsAgo > 3.0 && vpsRisk.is_live_execution_enabled) {
        issues.push(`🔴 <b>MT5 VPS Bridge Disconnected:</b> Last heartbeat was ${vpsMinsAgo.toFixed(1)} mins ago.`);
      }
    } else if (usesVps) {
      issues.push(`⚠️ <b>MT5 VPS Bridge:</b> No heartbeat timestamp found.`);
    }

    // ─────────────────────────────────────────────────────────────
    // PROBE 6: Market Data Freshness (market_data_pti)
    // ─────────────────────────────────────────────────────────────
    const { data: ptiCandles } = await supabase
      .from("market_data_pti")
      .select("symbol, timeframe, ts")
      .eq("timeframe", "30m")
      .order("ts", { ascending: false })
      .limit(20);

    const latestTs = ptiCandles?.[0]?.ts ? new Date(ptiCandles[0].ts).getTime() : 0;
    const candleHoursAgo = latestTs > 0 ? (Date.now() - latestTs) / (1000 * 60 * 60) : null;
    if (candleHoursAgo !== null && candleHoursAgo > 3.0) {
      // Check day of week (0 = Sunday, 6 = Saturday)
      const day = now.getUTCDay();
      const isWeekend = day === 6 || (day === 0 && now.getUTCHours() < 21);
      if (!isWeekend) {
        issues.push(`⚠️ <b>Market Data Stale:</b> Latest 30m candle is ${candleHoursAgo.toFixed(1)}h old.`);
      }
    }

    // ─────────────────────────────────────────────────────────────
    // PROBE 7: Treasury Solvency
    // ─────────────────────────────────────────────────────────────
    const { data: treasurySetting } = await supabase
      .from("system_settings")
      .select("value")
      .eq("key", "treasury_status")
      .maybeSingle();

    let solvencyRatio = 1.0;
    let isSolvent = true;
    if (treasurySetting?.value) {
      const val = typeof treasurySetting.value === "string" ? JSON.parse(treasurySetting.value) : treasurySetting.value;
      solvencyRatio = Number(val.solvency_ratio || 1.0);
      isSolvent = val.is_solvent !== false && solvencyRatio >= 1.0;
      if (!isSolvent) {
        issues.push(`🚨 <b>Treasury Insolvent:</b> Solvency ratio is ${solvencyRatio.toFixed(2)} (< 1.0).`);
      }
    }

    // ─────────────────────────────────────────────────────────────
    // PROBE 8: AI Evaluation Model Quota & Credit Balance Probe
    // ─────────────────────────────────────────────────────────────
    let apiTimeoutCount = 0;
    let isLlmExhausted = false;
    let llmErrorMessage = "";
    const llm = getLlmProvider();

    // 8A. Proactive live credit/quota ping against the active AI_PROVIDER
    if (llm.hasKey()) {
      try {
        await llm.text({ prompt: "ping", effort: "low", maxTokens: 1024 });
      } catch (probeErr: any) {
        if (llm.isCreditError(probeErr)) {
          isLlmExhausted = true;
          llmErrorMessage = probeErr.message;
        } else {
          console.warn(`[Agent SRE] ${llm.displayName} probe ping error:`, probeErr.message);
        }
      }
    } else {
      issues.push(`🚨 <b>AI provider not configured:</b> AI_PROVIDER=<code>${llm.id}</code> but its API key secret is missing. AI agents cannot evaluate signals.`);
    }

    // 8B. Retrospective Quota Exhaustion Audit Log Check
    const { data: quotaLogs } = await supabase
      .from("audit_log")
      .select("id, payload_json, created_at")
      .or("action.eq.AI_QUOTA_EXHAUSTED,action.eq.OPENAI_QUOTA_EXHAUSTED")
      .gte("created_at", oneHourAgoIso)
      .limit(5);

    if (isLlmExhausted || (quotaLogs && quotaLogs.length > 0)) {
      const displayMsg = llmErrorMessage || quotaLogs?.[0]?.payload_json?.message || "You have no credits remaining.";
      issues.push(
        `🚨 <b>CRITICAL: ${llm.displayName} Credit Balance Exhausted:</b> The ${llm.displayName} API account has run out of credits. Automated AI trading agents (agent-news, agent-day, agent-swing) cannot originate signals until topped up.\n👉 <b>Action:</b> <a href="${llm.billingUrl}">Add credits on the ${llm.displayName} billing page</a>\n<i>Details:</i> <code>${displayMsg.slice(0, 180)}</code>`
      );

      await insertAudit(supabase, {
        action: "AI_QUOTA_ALERT",
        payload_json: { provider: llm.id, error: "credit_balance_exhausted", message: displayMsg }
      });
    }

    // 8C. Model Timeouts & AI API Errors
    const { data: apiErrors, error: apiErrCheck } = await supabase
      .from("audit_log")
      .select("id, action, payload_json, created_at")
      .or("action.eq.API_TIMEOUT,action.eq.AI_API_ERROR,action.ilike.%AI_ERROR%")
      .gte("created_at", oneHourAgoIso);

    if (!apiErrCheck && apiErrors && apiErrors.length > 0) {
      const timeouts = apiErrors.filter((e: any) => e.action === "API_TIMEOUT");
      const paramErrors = apiErrors.filter((e: any) => e.action !== "API_TIMEOUT");
      apiTimeoutCount = timeouts.length;

      if (timeouts.length >= 3) {
        const sampleReason = timeouts[0]?.payload_json?.error || timeouts[0]?.payload_json?.reason || "API Outage";
        issues.push(`⚠️ <b>AI Model Outage (${timeouts.length} timeouts in last hour):</b> <code>${String(sampleReason).slice(0, 150)}</code>`);
      }

      if (paramErrors.length > 0) {
        const sampleErr = paramErrors[0]?.payload_json?.error || paramErrors[0]?.payload_json?.code || "AI API Error";
        issues.push(`🚨 <b>${llm.displayName} API / Parameter Error (${paramErrors.length} in last hour):</b> <code>${String(sampleErr).slice(0, 180)}</code>`);
      }
    }

    // 8D. Third-Party MetaAPI Rate Limit & Quota Degradation Sweep
    const { data: metaApiLogs } = await supabase
      .from("audit_log")
      .select("id, payload_json, created_at")
      .or("action.eq.METAAPI_RATE_LIMITED,action.ilike.%METAAPI_ERROR%,action.ilike.%TOO_MANY_REQUESTS%")
      .gte("created_at", oneHourAgoIso)
      .limit(5);

    if (metaApiLogs && metaApiLogs.length > 0) {
      issues.push(`⚠️ <b>MetaAPI Service Degraded (HTTP 429 / Rate Limited):</b> Fallback broker polling is experiencing rate limits.`);
    }

    // ─────────────────────────────────────────────────────────────
    // PROBE 9: Account Drawdown & Circuit Breaker Guardrails
    // ─────────────────────────────────────────────────────────────
    let drawdownBreachedCount = 0;
    const { data: allRiskAccounts } = await supabase
      .from("user_risk_settings")
      .select("user_id, portfolio_capital, daily_starting_equity, high_water_mark_equity, max_daily_drawdown_pct, max_drawdown_pct, auto_trade_enabled");

    if (allRiskAccounts && allRiskAccounts.length > 0) {
      for (const acc of allRiskAccounts) {
        const capital = Number(acc.portfolio_capital || 0);
        const dailyStart = Number(acc.daily_starting_equity || capital);
        const hwm = Number(acc.high_water_mark_equity || capital);
        const maxDailyDdPct = Number(acc.max_daily_drawdown_pct || 0.05);
        const maxTotalDdPct = Number(acc.max_drawdown_pct || 0.10);

        if (dailyStart > 0) {
          const currentDailyLoss = (dailyStart - capital) / dailyStart;
          if (currentDailyLoss >= maxDailyDdPct) {
            drawdownBreachedCount++;
            issues.push(`🚨 <b>Daily Drawdown Breached:</b> Account ${acc.user_id.slice(0, 8)} lost ${(currentDailyLoss * 100).toFixed(1)}% today (Max: ${(maxDailyDdPct * 100).toFixed(0)}%).`);
          }
        }

        if (hwm > 0) {
          const currentTotalLoss = (hwm - capital) / hwm;
          if (currentTotalLoss >= maxTotalDdPct) {
            drawdownBreachedCount++;
            issues.push(`🚨 <b>Max Total Drawdown Breached:</b> Account ${acc.user_id.slice(0, 8)} drawdown is ${(currentTotalLoss * 100).toFixed(1)}% from HWM (Max: ${(maxTotalDdPct * 100).toFixed(0)}%).`);
          }
        }
      }
    }

    // ─────────────────────────────────────────────────────────────
    // PROBE 10: Product health (rules in packages/core/health-checks.ts)
    // Things that broke silently before: a filter rejecting everything, signals
    // reaching no one, signup emails not arriving, the managed analyst stopping.
    // `notices` are worth knowing but do not make the system unhealthy.
    // ─────────────────────────────────────────────────────────────
    const notices: string[] = [];
    const sixHoursAgoIso = new Date(Date.now() - 6 * 3_600_000).toISOString();
    const dayAgoIso = new Date(Date.now() - 24 * 3_600_000).toISOString();
    try {
      const { data: funnel } = await supabase
        .from("audit_log")
        .select("action, payload_json")
        .gte("created_at", sixHoursAgoIso)
        .in("action", ["RESEARCH_RUN", "TRADE_SIGNAL_APPROVED", "REJECTED_BY_AI", "REJECTED_BY_DETERMINISTIC_FILTER",
          "REJECTED_BY_RISK_PRE_AI", "REJECTED_BY_HTF_ALIGNMENT_GATE", "REJECTED_BY_WEEKEND_PROXIMITY_GATE"])
        .limit(2000);
      const rows = funnel ?? [];
      const starved = pipelineStarvation({
        runs: rows.filter((r: any) => r.action === "RESEARCH_RUN").length,
        aiReached: rows.filter((r: any) => r.action === "TRADE_SIGNAL_APPROVED" || r.action === "REJECTED_BY_AI").length,
        preAiReasons: rows.filter((r: any) => r.action.startsWith("REJECTED_BY_") && r.action !== "REJECTED_BY_AI")
          .map((r: any) => String(r.payload_json?.reason ?? r.action)),
        windowHours: 6,
      });
      if (starved) issues.push(starved);
    } catch (e: any) {
      console.error("[Agent SRE] pipeline check failed:", e?.message);
    }

    try {
      const { data: recentSignals } = await supabase
        .from("trade_opportunities")
        .select("ai_summary")
        .gte("created_at", dayAgoIso)
        .neq("status", "REJECTED");
      const broadcastable = (recentSignals ?? []).filter((r: any) => /\[(S|A)-Tier\]/.test(r.ai_summary ?? "")).length;
      const { count: chats } = await supabase
        .from("user_risk_settings")
        .select("user_id", { count: "exact", head: true })
        .not("telegram_chat_id", "is", null);
      const undelivered = undeliveredSignals(broadcastable, chats ?? 0);
      if (undelivered) issues.push(undelivered);

      const { data: proSubs } = await supabase
        .from("user_subscriptions").select("user_id").eq("plan_tier", "pro").eq("status", "active");
      const proIds = (proSubs ?? []).map((r: any) => r.user_id);
      if (proIds.length > 0) {
        const { count: proChats } = await supabase
          .from("user_risk_settings")
          .select("user_id", { count: "exact", head: true })
          .in("user_id", proIds)
          .not("telegram_chat_id", "is", null);
        if ((proChats ?? 0) < proIds.length) {
          notices.push(`ℹ️ ${proIds.length - (proChats ?? 0)} of ${proIds.length} Alpha member(s) have not connected Telegram.`);
        }
      }
    } catch (e: any) {
      console.error("[Agent SRE] delivery check failed:", e?.message);
    }

    if (TG_TOKEN) {
      let info: WebhookInfo | null = null;
      try {
        const res = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/getWebhookInfo`, { signal: AbortSignal.timeout(8000) });
        const body = await res.json();
        info = body?.ok ? body.result : null;
      } catch (_) { info = null; }
      const webhookIssue = telegramWebhookIssue(info, now);
      if (webhookIssue) issues.push(webhookIssue);
    }

    try {
      const { data: signupStats, error: signupError } = await supabase.rpc("sre_signup_email_stats");
      if (!signupError && signupStats?.[0]) {
        const signupIssue = unconfirmedSignupsIssue(Number(signupStats[0].unconfirmed_over_24h ?? 0));
        if (signupIssue) issues.push(signupIssue);
        else if (Number(signupStats[0].unconfirmed_over_24h ?? 0) > 0) {
          notices.push(`ℹ️ ${signupStats[0].unconfirmed_over_24h} recent signup(s) still unconfirmed after 24h.`);
        }
      }
    } catch (e: any) {
      console.error("[Agent SRE] signup check failed:", e?.message);
    }

    try {
      const latest = async (profile: string) => {
        const { data } = await supabase.from("analyst_proposals").select("created_at")
          .eq("profile", profile).order("created_at", { ascending: false }).limit(1).maybeSingle();
        return data?.created_at ? new Date(data.created_at) : null;
      };
      const analystIssue = analystGapIssue(now, await latest("intraday"), await latest("swing"));
      if (analystIssue) issues.push(analystIssue);
    } catch (e: any) {
      console.error("[Agent SRE] analyst check failed:", e?.message);
    }

    try {
      const { count: masters } = await supabase
        .from("user_risk_settings")
        .select("user_id", { count: "exact", head: true })
        .eq("is_master_account", true);
      if ((masters ?? 0) === 0) {
        notices.push(`ℹ️ No master account: the agents size risk on the default $5,000 balance.`);
      }
    } catch (_) { /* notice only */ }
    if (signalOnlyMode) notices.push(`ℹ️ Signal-only mode: live trading is off, signals are scored by resolve-outcomes.`);

    // ─────────────────────────────────────────────────────────────
    // TELEMETRY SUMMARY & INCIDENT ALERTING
    // ─────────────────────────────────────────────────────────────
    const isHealthy = issues.length === 0;
    const reportPayload = {
      timestamp: now.toISOString(),
      is_healthy: isHealthy,
      cron_failures: cronFailuresCount,
      vps_latency_mins: vpsMinsAgo,
      solvency_ratio: solvencyRatio,
      market_data_latency_hours: candleHoursAgo,
      api_timeouts_count: apiTimeoutCount,
      drawdown_breaches_count: drawdownBreachedCount,
      committed_portfolio_heat_usd: Number(totalCommittedHeatUsd.toFixed(2)),
      max_heat_budget_usd: Number(maxHeatBudgetUsd.toFixed(2)),
      heat_utilization_pct: heatUtilizationPct,
      pending_approval_count: pendingApprovalCount,
      issues_count: issues.length,
      issues,
      notices,
      signal_only_mode: signalOnlyMode,
      remediations_count: autoRemediations.length,
      autoRemediations,
    };

    // 1. Insert Audit Log Heartbeat
    await insertAudit(supabase, {
      action: isHealthy ? "SRE_HEARTBEAT" : "SRE_HEALTH_ALERT",
      payload_json: reportPayload,
    });

    if (autoRemediations.length > 0) {
      await insertAudit(supabase, {
        action: "SRE_AUTO_REMEDIATION",
        payload_json: { remediations: autoRemediations },
      });
    }

    // 2. Telemetry Unit Humanizers
    const vpsLatencyDisplay = !usesVps
      ? "Not in use (MetaApi execution)"
      : vpsMinsAgo === null
      ? "N/A"
      : vpsMinsAgo < 1
        ? `${Math.round(vpsMinsAgo * 60)}s (Optimal)`
        : vpsMinsAgo < 5
          ? `${vpsMinsAgo.toFixed(1)}m (Active)`
          : `${vpsMinsAgo.toFixed(1)}m ⚠️ (Delayed)`;

    const candleLatencyDisplay = candleHoursAgo === null
      ? "N/A"
      : candleHoursAgo < 1
        ? `${Math.round(candleHoursAgo * 60)}m (Real-time)`
        : `${candleHoursAgo.toFixed(1)}h ⚠️ (Lagging)`;

    const solvencyDisplay = `${solvencyRatio.toFixed(2)}x Reserve Ratio (${solvencyRatio >= 1.5 ? "Healthy" : "Tight"})`;
    const aiErrorsDisplay = `${apiTimeoutCount} in last hour`;
    const heatDisplay = maxHeatBudgetUsd > 0
      ? `$${totalCommittedHeatUsd.toFixed(2)} / $${maxHeatBudgetUsd.toFixed(2)} (${heatUtilizationPct}%)`
      : "N/A";

    // 3. Intelligent Alert Throttling (Suppress identical recurring errors within 4 hours)
    let shouldNotifyTelegram = false;
    const dailyDigest = isDailyDigestRun(now);
    if (dailyDigest) shouldNotifyTelegram = true;
    if (!dailyDigest && (!isHealthy || autoRemediations.length > 0)) {
      if (autoRemediations.length > 0) {
        shouldNotifyTelegram = true;
      } else {
        const { data: lastAlert } = await supabase
          .from("audit_log")
          .select("created_at, payload_json")
          .eq("action", "SRE_HEALTH_ALERT")
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();

        const lastAlertTime = lastAlert?.created_at ? new Date(lastAlert.created_at).getTime() : 0;
        const hoursSinceLastAlert = (Date.now() - lastAlertTime) / (1000 * 60 * 60);

        const prevIssues = JSON.stringify(lastAlert?.payload_json?.issues || []);
        const currentIssues = JSON.stringify(issues);
        const isIdenticalAlert = prevIssues === currentIssues;

        if (!isIdenticalAlert || hoursSinceLastAlert >= 4) {
          shouldNotifyTelegram = true;
        } else {
          console.log(`[Agent SRE] Suppressed identical recurring SRE Telegram alert (${hoursSinceLastAlert.toFixed(1)}h since last broadcast).`);
        }
      }
    }

    if (shouldNotifyTelegram) {
      const tgLines = [
        `🤖 <b>AGENT SRE | SYSTEM HEALTH REPORT</b>`,
        `⏱ <i>${now.toUTCString()}</i>`,
        `━━━━━━━━━━━━━━━━━━━━━`,
        isHealthy
          ? (autoRemediations.length > 0 ? `🟢 <b>Status:</b> Healthy (Self-Healing Executed)` : `🟢 <b>Status:</b> Healthy (daily check-in: if this stops arriving, agent-sre is down)`)
          : `🔴 <b>Status:</b> Action Required (${issues.length} Anomal${issues.length > 1 ? "ies" : "y"})`,
        ``,
      ];

      if (issues.length > 0) {
        tgLines.push(`<b>Active Incidents:</b>`);
        tgLines.push(...issues);
        tgLines.push(``);
      }

      if (autoRemediations.length > 0) {
        tgLines.push(`<b>Autonomous Remediations Applied:</b>`);
        for (const rem of autoRemediations) {
          tgLines.push(`• ✅ <i>${rem}</i>`);
        }
        tgLines.push(``);
      }

      if (notices.length > 0) {
        tgLines.push(`<b>Notices:</b>`);
        tgLines.push(...notices);
        tgLines.push(``);
      }

      tgLines.push(`<b>System Telemetry Health:</b>`);
      tgLines.push(`• VPS Heartbeat: <code>${vpsLatencyDisplay}</code>`);
      tgLines.push(`• Candle Feed: <code>${candleLatencyDisplay}</code>`);
      tgLines.push(`• Treasury Solvency: <code>${solvencyDisplay}</code>`);
      tgLines.push(`• Portfolio Heat: <code>${heatDisplay}</code>`);
      if (pendingApprovalCount > 0) {
        tgLines.push(`• Pending Approvals: <code>${pendingApprovalCount} setups</code>`);
      }
      tgLines.push(`• AI Service Errors: <code>${aiErrorsDisplay}</code>`);

      await notifyTelegram(tgLines.join("\n"));
    }

    console.log(`[Agent SRE] Execution complete. Healthy: ${isHealthy}. Issues: ${issues.length}. Remediations: ${autoRemediations.length}.`);

    return new Response(JSON.stringify(reportPayload), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (error: any) {
    console.error("[Agent SRE] Unhandled exception:", error);
    await notifyTelegram(`🚨 <b>AGENT SRE CRASH:</b> <code>${error.message}</code>`);
    return new Response(JSON.stringify({ error: error.message }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});
