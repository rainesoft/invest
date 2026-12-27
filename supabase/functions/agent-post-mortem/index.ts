import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "npm:@supabase/supabase-js@2.108.2";
import { insertAuditLog } from "../../../packages/core/audit.ts";
import { llmText, hasLlmKey } from "../../../packages/core/llm/index.ts";
import { safeEqual } from "../../../packages/core/auth.ts";
import { sendLongTelegramMessage } from "../../../packages/core/telegram.ts";
import { buildCalibrationTable, calibrationMarkdown, type CalibrationTable } from "../../../packages/strategy/calibration.ts";
import { buildEdgeModelReport, edgeModelMarkdown, type EdgeModelReport } from "../../../packages/strategy/edge-model.ts";

/**
 * ╔══════════════════════════════════════════════════════════════════════════╗
 * ║                 AGENT POST-MORTEM & WEEKLY INTELLIGENCE                  ║
 * ║  Unified hub for Institutional CRO Deep-Dives and Executive Reporting    ║
 * ╚══════════════════════════════════════════════════════════════════════════╝
 */

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const CRON_SECRET = Deno.env.get("CRON_SECRET") || "";
const TG_TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
const TG_CHAT = Deno.env.get("TELEGRAM_CHAT_ID") ?? "";

/**
 * Confidence calibration over ALL scored, filled, published signals (not only this week's): the
 * table needs about 100 trades before it means anything. Read-only reporting; no signal decision
 * uses it. A win is a positive net R, as in the weekly figures.
 */
/**
 * Edge model over scored, filled signals that carry features_json (saved from 27 Dec 2026). Uses
 * shadow rows too: they are scored like published ones and are the fastest way to build the
 * sample. Read-only; inactive below MIN_EDGE_MODEL_N rows.
 */
async function edgeModelReport(supabase: any): Promise<EdgeModelReport | null> {
  const { data, error } = await supabase
    .from("trade_opportunities")
    .select("features_json, r_multiple, created_at")
    .not("scored_at", "is", null)
    .not("filled_at", "is", null)
    .not("r_multiple", "is", null)
    .not("features_json", "is", null)
    .order("created_at", { ascending: false })
    .limit(5000);
  if (error) {
    console.error("[Agent Post-Mortem] edge model query failed:", error.message);
    return null;
  }
  return buildEdgeModelReport((data ?? []).map((r: any) => ({
    features: r.features_json,
    won: Number(r.r_multiple) > 0,
    r: Number(r.r_multiple),
    at: r.created_at,
  })));
}

async function confidenceCalibration(supabase: any): Promise<CalibrationTable | null> {
  const { data, error } = await supabase
    .from("trade_opportunities")
    .select("confidence, r_multiple")
    .not("scored_at", "is", null)
    .not("published_at", "is", null)
    .not("filled_at", "is", null)
    .not("r_multiple", "is", null)
    .not("confidence", "is", null)
    .order("created_at", { ascending: false })
    .limit(5000);
  if (error) {
    console.error("[Agent Post-Mortem] calibration query failed:", error.message);
    return null;
  }
  return buildCalibrationTable((data ?? []).map((r: any) => ({
    confidence: Number(r.confidence),
    r_multiple: Number(r.r_multiple),
    won: Number(r.r_multiple) > 0,
  })));
}

/** The AI review kept in the audit row, so it survives a failed Telegram send. */
const MAX_STORED_REPORT_CHARS = 60_000;

/**
 * Sends a report of any length, split into parts under Telegram's limit. Returns true only
 * when Telegram accepted every part (a part with broken formatting is resent as plain text).
 */
async function notifyTelegram(text: string, parseMode: "HTML" | "Markdown" = "HTML"): Promise<boolean> {
  if (!TG_TOKEN || !TG_CHAT) {
    console.warn("[Agent Post-Mortem] TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is not set; report not sent.");
    return false;
  }
  const res = await sendLongTelegramMessage({ token: TG_TOKEN, chatId: TG_CHAT, text, parseMode, disablePreview: true });
  if (!res.ok) {
    console.error(`[Agent Post-Mortem] Telegram delivered ${res.delivered}/${res.parts} part(s): ${res.firstError}`);
  } else if (res.plainFallbacks > 0) {
    console.warn(`[Agent Post-Mortem] ${res.plainFallbacks}/${res.parts} part(s) sent as plain text after a formatting error.`);
  }
  return res.ok;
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
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { db: { schema: 'invest' } });

    let body: any = {};
    if (req.method === "POST") {
      try {
        const text = await req.text();
        if (text && text.trim().length > 0) {
          body = JSON.parse(text);
        }
      } catch (_) {}
    }

    const mode = body?.mode || body?.action || "ALL"; // "EXECUTIVE_SUMMARY" | "CRO_REPORT" | "ALL"
    const lookbackDays = Number(body?.days || 7);

    const lookbackDate = new Date();
    lookbackDate.setDate(lookbackDate.getDate() - lookbackDays);
    const dateString = lookbackDate.toISOString();

    console.log(`[Agent Post-Mortem] Starting ${mode} evaluation for past ${lookbackDays} days (since ${dateString})...`);

    // ─────────────────────────────────────────────────────────────
    // 1. Fetch Closed Opportunities & User Trades
    // ─────────────────────────────────────────────────────────────
    // Published signals scored in the window by resolve-outcomes (packages/backtest/live-scoring.ts):
    // r_multiple is net of spread and slippage, and null for orders that never filled.
    const { data: opportunities, error: oppsError } = await supabase
      .from("trade_opportunities")
      .select("id, symbol, side, timeframe, status, r_multiple, cost_r, filled_at, exit_reason, ai_summary, ai_risks, created_at, closed_at")
      .not("scored_at", "is", null)
      .not("published_at", "is", null)
      .gte("closed_at", dateString);

    if (oppsError) throw oppsError;

    const { data: closedTrades, error: tradesError } = await supabase
      .from("user_trades")
      .select("id, symbol, side, status, profit_usd, closed_at, trade_type, created_at, opportunity_id")
      .gte("created_at", dateString)
      .in("status", ["CLOSED", "AUTO_CLOSED", "EXPIRED", "FAILED", "WON", "LOST"]);

    if (tradesError) throw tradesError;

    // ─────────────────────────────────────────────────────────────
    // 2. Compute Core Financial & Performance Metrics
    // ─────────────────────────────────────────────────────────────
    // Filled trades only; unfilled orders are reported separately, not as 0R.
    const resolvedOpps = opportunities?.filter((o: any) => o.filled_at && o.r_multiple !== null) || [];
    const totalResolvedOpps = resolvedOpps.length;
    const unfilledOpps = (opportunities?.length || 0) - totalResolvedOpps;
    let wonOpps = 0;
    let netR = 0;
    let costR = 0;
    const rs: number[] = [];

    for (const opp of resolvedOpps) {
      const r = Number(opp.r_multiple);
      if (r > 0) wonOpps++;
      netR += r;
      costR += Number(opp.cost_r ?? 0);
      rs.push(r);
    }

    const expectancy = totalResolvedOpps > 0 ? netR / totalResolvedOpps : 0;
    const sd = rs.length > 1 ? Math.sqrt(rs.reduce((a, r) => a + (r - expectancy) ** 2, 0) / (rs.length - 1)) : 0;
    const tStat = sd > 0 ? expectancy / (sd / Math.sqrt(rs.length)) : 0;
    const oppWinRate = totalResolvedOpps > 0 ? ((wonOpps / totalResolvedOpps) * 100).toFixed(1) : "0.0";
    const signed = (x: number) => (x > 0 ? `+${x.toFixed(2)}` : x.toFixed(2));
    const formattedNetR = signed(netR);

    // User Trades PnL metrics
    const stats: Record<string, { wins: number; losses: number; total_pnl: number; count: number }> = {};
    let totalWins = 0;
    let totalLosses = 0;
    let totalPnL = 0;

    const completedTrades = closedTrades?.filter((t: any) => t.profit_usd !== null) || [];
    for (const trade of completedTrades) {
      if (!stats[trade.symbol]) stats[trade.symbol] = { wins: 0, losses: 0, total_pnl: 0, count: 0 };
      const pnl = Number(trade.profit_usd) || 0;
      stats[trade.symbol].count++;
      stats[trade.symbol].total_pnl += pnl;
      totalPnL += pnl;
      if (pnl > 0) {
        stats[trade.symbol].wins++;
        totalWins++;
      } else {
        stats[trade.symbol].losses++;
        totalLosses++;
      }
    }

    const totalTradeCount = totalWins + totalLosses;
    const tradeWinRate = totalTradeCount > 0 ? ((totalWins / totalTradeCount) * 100).toFixed(1) + "%" : "0%";

    const summaryPayload = {
      evaluated_days: lookbackDays,
      signals_closed: opportunities?.length || 0,
      filled_trades: totalResolvedOpps,
      unfilled_orders: unfilledOpps,
      won_opportunities: wonOpps,
      lost_opportunities: totalResolvedOpps - wonOpps,
      opportunity_win_rate: `${oppWinRate}%`,
      net_r_multiple: formattedNetR,
      expectancy_r_per_trade: signed(expectancy),
      expectancy_t_stat: Number(tStat.toFixed(2)),
      costs_r_total: costR.toFixed(2),
      scoring: "Net of spread and slippage; stop-first on ambiguous bars; bar-close stops at the real exit price.",
      total_executed_trades: totalTradeCount,
      realized_pnl_usd: totalPnL.toFixed(2),
      trade_win_rate: tradeWinRate,
      symbol_breakdown: stats,
    };

    const calibration = await confidenceCalibration(supabase).catch((e: any) => {
      console.error("[Agent Post-Mortem] calibration failed:", e);
      return null;
    });
    const calibrationSummary = calibration && {
      scored_signals: calibration.n,
      active: calibration.active,
      brier: calibration.brier === null ? null : Number(calibration.brier.toFixed(3)),
      brier_skill: calibration.brierSkill === null ? null : Number(calibration.brierSkill.toFixed(2)),
      buckets: calibration.buckets.map((b) => ({
        confidence: b.label,
        n: b.n,
        win_rate: b.winRate === null ? null : Number(b.winRate.toFixed(3)),
        mean_r: b.meanR === null ? null : Number(b.meanR.toFixed(2)),
        calibrated: b.shrunkWinRate === null ? null : Number(b.shrunkWinRate.toFixed(3)),
      })),
    };

    const edgeModel = await edgeModelReport(supabase).catch((e: any) => {
      console.error("[Agent Post-Mortem] edge model failed:", e);
      return null;
    });
    const edgeModelSummary = edgeModel && {
      scored_with_features: edgeModel.n,
      active: edgeModel.active,
      useful: edgeModel.useful,
      holdout_skill: edgeModel.holdoutSkill,
      holdout_sa: edgeModel.holdoutSA,
    };

    let executiveMessageSent = false;
    let croReportSent = false;

    // ─────────────────────────────────────────────────────────────
    // 3. EXECUTIVE SUMMARY (Public / Social Media Summary)
    // ─────────────────────────────────────────────────────────────
    if (mode === "EXECUTIVE_SUMMARY" || mode === "ALL") {
      const executiveCopy = [
        `📊 <b>RaineInvest Alpha Engine: Weekly Audit</b>`,
        ``,
        `Every published signal, scored after costs.`,
        ``,
        `🔹 <b>Net Performance:</b> <code>${formattedNetR}R</code> over <code>${totalResolvedOpps}</code> filled trade(s)`,
        `🔹 <b>Expectancy:</b> <code>${signed(expectancy)}R per trade</code>`,
        `🔹 <b>Win Rate:</b> <code>${oppWinRate}%</code>`,
        `🔹 <b>Unfilled orders:</b> <code>${unfilledOpps}</code> (not counted as trades)`,
        `🔹 <b>Realized PnL:</b> <code>$${totalPnL.toFixed(2)}</code>`,
        ``,
        `<i>Scored net of spread and slippage. Past results do not guarantee future returns.</i>`,
        ``,
        `<i>Live ledger and delayed feed are available at https://raineinvest.com.</i>`,
      ].join("\n");

      executiveMessageSent = await notifyTelegram(executiveCopy, "HTML");
    }

    // ─────────────────────────────────────────────────────────────
    // 4. CRO INSTITUTIONAL DEEP-DIVE (Shadow Ledger + LLM Review)
    // ─────────────────────────────────────────────────────────────
    let reflectionReport = "";
    if (mode === "CRO_REPORT" || mode === "ALL") {
      const META_TOKEN = Deno.env.get("META_API_TOKEN") || "";
      const META_ACCOUNT = Deno.env.get("META_API_ACCOUNT_ID") || "";
      const META_BASE_URL = Deno.env.get("META_API_BASE_URL") || "https://mt-client-api-v1.london.agiliumtrade.ai";

      // 4A. Shadow Ledger Evaluation
      const { data: shadowPending } = await supabase
        .from("shadow_ledger")
        .select("*")
        .eq("status", "PENDING")
        .gte("created_at", dateString);

      if (shadowPending && shadowPending.length > 0 && META_TOKEN && META_ACCOUNT) {
        console.log(`[Agent Post-Mortem] Evaluating ${shadowPending.length} raw AI signals in Shadow Ledger...`);
        for (const sig of shadowPending) {
          try {
            if (!sig.take_profit || !sig.stop_loss) continue;
            const startTime = new Date(sig.created_at).toISOString();
            const url = `${META_BASE_URL}/users/current/accounts/${META_ACCOUNT}/historical-market-data/symbols/${sig.symbol}/candles/1h?startTime=${startTime}&limit=100`;
            const res = await fetch(url, { signal: AbortSignal.timeout(20_000), headers: { "auth-token": META_TOKEN } });
            if (!res.ok) continue;
            const candles = await res.json();

            let finalStatus = "PENDING";
            for (const candle of candles) {
              const high = candle.high;
              const low = candle.low;
              if (sig.side === "LONG") {
                if (low <= sig.stop_loss) { finalStatus = "LOST"; break; }
                if (high >= sig.take_profit) { finalStatus = "WON"; break; }
              } else if (sig.side === "SHORT") {
                if (high >= sig.stop_loss) { finalStatus = "LOST"; break; }
                if (low <= sig.take_profit) { finalStatus = "WON"; break; }
              }
            }

            if (finalStatus !== "PENDING") {
              await supabase
                .from("shadow_ledger")
                .update({ status: finalStatus, evaluated_at: new Date().toISOString() })
                .eq("id", sig.id);
            }
          } catch (e) {
            console.error(`[Agent Post-Mortem] Shadow evaluation error for ${sig.id}:`, e);
          }
        }
      }

      // 4B. Aggregate Shadow Stats
      const shadowStats: Record<string, any> = {};
      const { data: shadowEvaluated } = await supabase
        .from("shadow_ledger")
        .select("symbol, timeframe, status")
        .in("status", ["WON", "LOST"])
        .gte("created_at", dateString);

      if (shadowEvaluated) {
        for (const sig of shadowEvaluated) {
          const key = `${sig.symbol} (${sig.timeframe})`;
          if (!shadowStats[key]) shadowStats[key] = { wins: 0, losses: 0, total: 0 };
          shadowStats[key].total++;
          if (sig.status === "WON") shadowStats[key].wins++;
          if (sig.status === "LOST") shadowStats[key].losses++;
        }
        for (const key in shadowStats) {
          shadowStats[key].win_rate =
            shadowStats[key].total > 0
              ? ((shadowStats[key].wins / shadowStats[key].total) * 100).toFixed(1) + "%"
              : "0%";
        }
      }

      // 4C. LLM Reflection Analysis (provider set by AI_PROVIDER)
      if (hasLlmKey()) {
        const llmPayload = {
          summary: summaryPayload,
          confidence_calibration: calibrationSummary, edge_model: edgeModelSummary,
          shadow_ledger_stats: shadowStats,
          sample_opportunities: opportunities?.slice(0, 30).map((o: any) => ({
            symbol: o.symbol,
            side: o.side,
            status: o.status,
            r_multiple: o.r_multiple,
            rationale: o.ai_summary,
            risks: o.ai_risks,
          })),
        };

        const systemPrompt = `You are the Chief Risk Officer and Lead Post-Mortem Analyst for an institutional AI-driven hedge fund.
Review the provided weekly performance payload.
Analyze:
1. Overall Performance Summary (Win rate, net R-multiple, realized PnL).
2. Asset-by-Asset Breakdown (Which pairs performed best/worst).
3. Shadow Ledger Analysis (Theoretical predictive accuracy vs actual executions).
4. Root Cause Analysis of Failures (Regime misalignment, chop, volatility spikes).
5. Actionable CRO Directives for next week.
Format in clear, institutional Markdown without wrapping the entire output in code blocks.`;

        try {
          reflectionReport = await llmText({
            system: systemPrompt,
            prompt: `Weekly Performance Data:\n${JSON.stringify(llmPayload, null, 2)}`,
            effort: "medium",
            maxTokens: 16000,
          });
          if (reflectionReport) {
            const header = `🧠 *AI WEEKLY POST-MORTEM & RISK REPORT* 🧠\n\n`;
            croReportSent = await notifyTelegram(header + reflectionReport, "Markdown");
          }
        } catch (aiErr) {
          console.error("[Agent Post-Mortem] LLM reflection failed:", aiErr);
        }
      }

      // 4D. Confidence calibration (reporting only).
      if (calibration) {
        await notifyTelegram(`*Confidence calibration*\n\n\`\`\`\n${calibrationMarkdown(calibration)}\n\`\`\``, "Markdown");
      }
      if (edgeModel) {
        await notifyTelegram(`*Edge model*\n\n\`\`\`\n${edgeModelMarkdown(edgeModel)}\n\`\`\``, "Markdown");
      }
    }

    // ─────────────────────────────────────────────────────────────
    // 5. Audit Logging
    // ─────────────────────────────────────────────────────────────
    await insertAuditLog(supabase, {
      action: "WEEKLY_POST_MORTEM_GENERATED",
      actor_type: "SYSTEM",
      entity_type: "analytics",
      payload_json: {
        mode,
        summary: summaryPayload,
        confidence_calibration: calibrationSummary, edge_model: edgeModelSummary,
        executiveMessageSent,
        croReportSent,
        // Kept whether or not Telegram accepted it: the review is the week's lessons.
        cro_report: reflectionReport ? reflectionReport.slice(0, MAX_STORED_REPORT_CHARS) : null,
        cro_report_truncated: reflectionReport.length > MAX_STORED_REPORT_CHARS,
      },
    });

    return new Response(
      JSON.stringify({
        success: true,
        mode,
        summary: summaryPayload,
        confidence_calibration: calibrationSummary, edge_model: edgeModelSummary,
        executive_broadcast: executiveMessageSent,
        cro_report: croReportSent,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  } catch (error: any) {
    console.error("[Agent Post-Mortem] Exception:", error);
    return new Response(JSON.stringify({ error: error.message }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});
