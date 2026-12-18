import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "npm:@supabase/supabase-js@2.108.2";
import { insertAuditLog } from "../../../packages/core/audit.ts";
import { isMarketOpen } from "../../../packages/core/market.ts";
import { llmText, hasLlmKey } from "../../../packages/core/llm/index.ts";
import { resolveProposal, type OutcomeBar } from "../../../packages/strategy/analyst-outcome.ts";

/**
 * Scores open managed-analyst proposals (invest.analyst_proposals) against the cached
 * 30m bars. Shadow only: nothing here touches trade_opportunities or the broker.
 */
async function resolveAnalystProposals(supabase: any): Promise<{ resolved: number; filled: number; error?: string }> {
  const { data: rows, error } = await supabase
    .from("analyst_proposals")
    .select("id, profile, symbol, direction, entry_price, stop_loss, take_profit_1, take_profit_2, created_at, expires_at, filled_at")
    .eq("decision", "TRADE").eq("check_status", "ACCEPTED").is("outcome", null)
    .order("created_at", { ascending: true }).limit(200);
  if (error) return { resolved: 0, filled: 0, error: error.message };

  const bySymbol = new Map<string, any[]>();
  for (const r of rows ?? []) bySymbol.set(r.symbol, [...(bySymbol.get(r.symbol) ?? []), r]);

  let resolved = 0;
  let filled = 0;
  const now = new Date();
  for (const [symbol, props] of bySymbol) {
    const { data: raw, error: barsError } = await supabase
      .from("market_data_pti")
      .select("ts, h, l, c, revision")
      .eq("symbol", symbol).eq("timeframe", "30m")
      .gte("ts", props[0].created_at)
      .order("ts", { ascending: true }).order("revision", { ascending: false })
      .limit(1000);
    if (barsError) {
      console.error(`[Analyst Outcomes] bars for ${symbol}: ${barsError.message}`);
      continue;
    }
    // Latest revision of each bar only.
    const bars: OutcomeBar[] = [];
    let lastTs = "";
    for (const b of raw ?? []) {
      if (b.ts === lastTs) continue;
      lastTs = b.ts;
      bars.push({ ts: b.ts, h: Number(b.h), l: Number(b.l), c: Number(b.c) });
    }
    for (const p of props) {
      const res = resolveProposal(p, bars, now);
      const patch: Record<string, unknown> = {};
      if (res.outcome) Object.assign(patch, { outcome: res.outcome, outcome_at: res.outcome_at, r_multiple: res.r_multiple });
      if (res.filled_at && res.filled_at !== p.filled_at) patch.filled_at = res.filled_at;
      if (Object.keys(patch).length === 0) continue;
      const { error: upError } = await supabase.from("analyst_proposals").update(patch).eq("id", p.id).is("outcome", null);
      if (upError) {
        console.error(`[Analyst Outcomes] update ${p.id}: ${upError.message}`);
        continue;
      }
      if (res.outcome) resolved++;
      else filled++;
    }
  }
  if (resolved + filled > 0) console.log(`[Analyst Outcomes] resolved ${resolved}, newly filled ${filled}`);
  return { resolved, filled };
}

serve(async (req) => {

  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) {
    return new Response(JSON.stringify({ ok: false, error: "Missing env vars" }), { status: 500 });
  }

  const authHeader = req.headers.get("Authorization");
  const cronSecretHeader = req.headers.get("x-cron-secret");
  const cronSecretEnv = Deno.env.get("CRON_SECRET");
  
  const isAuthorized = 
    authHeader === `Bearer ${key}` || 
    (cronSecretHeader && cronSecretEnv && cronSecretHeader === cronSecretEnv);

  if (!isAuthorized) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { "Content-Type": "application/json" } });
  }
  
  const supabase = createClient(url, key, { db: { schema: 'invest' } });

  // Managed-analyst proposals are scored first, independently of the signals below.
  const analyst = await resolveAnalystProposals(supabase).catch((e: any) => ({ resolved: 0, filled: 0, error: String(e?.message ?? e) }));

  // 1. Fetch active signals
  const { data: openSignals, error: fetchError } = await supabase
    .from("trade_opportunities")
    .select("*")
    .eq("status", "APPROVED");

  if (fetchError || !openSignals || openSignals.length === 0) {
    return new Response(JSON.stringify({ ok: true, message: "No active signals to evaluate", analyst }), { status: 200 });
  }

  const results = [];

  // 2. The Price Action Check (The Simulator)
  for (const signal of openSignals) {
    const { symbol, side, timeframe, created_at, entry_plan_json, stop_plan_json, take_profit_json } = signal;
    
    if (req.method === "POST" && !isMarketOpen(symbol)) {
      continue;
    }
    
    const entryPrice = entry_plan_json?.price ?? entry_plan_json?.limit_price ?? entry_plan_json?.entry_price;
    // Safety check
    if (entryPrice === undefined || entryPrice === null || !stop_plan_json?.stop || !take_profit_json?.tp) {
      continue;
    }
    
    const stopLoss = stop_plan_json.stop;
    const takeProfit = take_profit_json.tp;

    // Check if this opportunity has live open trades on the broker
    const { data: openLegs } = await supabase
      .from("user_trades")
      .select("id, status")
      .eq("opportunity_id", signal.id)
      .in("status", ["OPEN", "PENDING", "VPS_PENDING", "VPS_PROCESSING"]);

    if (openLegs && openLegs.length > 0) {
      // Live broker trade is actively managed by MT5 VPS EA / Position Manager.
      // Do not simulate or prematurely expire active broker positions.
      continue;
    }

    // Fetch subsequent candles for this symbol from market_data_pti
    const { data: candles } = await supabase
      .from("market_data_pti")
      .select("ts, o, h, l, c")
      .eq("symbol", symbol)
      .eq("timeframe", timeframe)
      .gt("ts", created_at)
      .order("ts", { ascending: true });

    if (!candles || candles.length === 0) {
      continue; // No new market data yet
    }

    let outcome: 'WON' | 'LOST' | 'EXPIRED' | null = null;
    let rMultiple = 0;
    let closedAt = null;
    let state: 'PENDING' | 'ACTIVE' = 'PENDING';

    // Calculate actual risk in price units to compute real R-multiple
    const riskPerUnit = Math.abs(entryPrice - stopLoss);
    const catastrophicBuffer = riskPerUnit * 2.0;

    for (let i = 0; i < candles.length; i++) {
      const candle = candles[i];

      // Enforce 20-Period Anticipation Horizon: Expire setup if 20 bars elapsed without conclusion
      if (i >= 20 && outcome === null) {
        outcome = 'EXPIRED';
        closedAt = candle.ts;
        break;
      }

      if (side === 'BULLISH' || side === 'LONG') {
        if (state === 'PENDING') {
          // Has price reached our Entry?
          if ((candle.l <= entryPrice && candle.h >= entryPrice) || 
              (entry_plan_json.type?.includes("Limit") ? candle.l <= entryPrice : candle.h >= entryPrice)) {
            state = 'ACTIVE';
          }
        }

        if (state === 'ACTIVE') {
          // 1. Did the candle hit TP? (Take Profit is a limit order -> wick touch triggers WON)
          if (candle.h >= takeProfit) {
            outcome = 'WON';
            rMultiple = riskPerUnit > 0 ? (takeProfit - entryPrice) / riskPerUnit : 2.0;
            closedAt = candle.ts;
            break;
          }
          // 2. Bar-Close Stop Loss (Trading Central Institutional Rule):
          // Evaluated strictly on confirmed bar close (candle.c), allowing intra-bar wicks to breathe
          // Catastrophic safety threshold (2x ATR beyond stop) also triggers
          else if (candle.c <= stopLoss || (candle.l <= stopLoss - catastrophicBuffer)) {
            outcome = 'LOST';
            rMultiple = riskPerUnit > 0 ? -((entryPrice - stopLoss) / riskPerUnit) : -1.0;
            closedAt = candle.ts;
            break;
          }
        }
      } else if (side === 'BEARISH' || side === 'SHORT') {
        if (state === 'PENDING') {
          // Has price reached our Entry?
          if ((candle.h >= entryPrice && candle.l <= entryPrice) ||
              (entry_plan_json.type?.includes("Limit") ? candle.h >= entryPrice : candle.l <= entryPrice)) {
            state = 'ACTIVE';
          }
        }

        if (state === 'ACTIVE') {
          // 1. Did the candle hit TP? (Take Profit is a limit order -> wick touch triggers WON)
          if (candle.l <= takeProfit) {
            outcome = 'WON';
            rMultiple = riskPerUnit > 0 ? (entryPrice - takeProfit) / riskPerUnit : 2.0;
            closedAt = candle.ts;
            break;
          }
          // 2. Bar-Close Stop Loss (Trading Central Institutional Rule):
          // Evaluated strictly on confirmed bar close (candle.c), allowing intra-bar wicks to breathe
          // Catastrophic safety threshold (2x ATR beyond stop) also triggers
          else if (candle.c >= stopLoss || (candle.h >= stopLoss + catastrophicBuffer)) {
            outcome = 'LOST';
            rMultiple = riskPerUnit > 0 ? -((stopLoss - entryPrice) / riskPerUnit) : -1.0;
            closedAt = candle.ts;
            break;
          }
        }
      }
    }

    // 3. Real-Time AI Post-Mortem (Feedback Loop)
    let finalAiSummary = signal.ai_summary;
    if (outcome === 'LOST' && hasLlmKey()) {
      try {
        console.log(`[Post-Mortem] Triggering real-time reflection for ${symbol}...`);
        const recentCandles = candles.slice(-10); // Last 10 candles leading to the stop loss
        const prompt = `You are a Post-Mortem AI for an algorithmic trading desk.
A recent ${side} trade on ${symbol} just hit its Stop Loss.

[ORIGINAL AI REASONING]:
${signal.ai_summary}

[TRADE PARAMETERS]:
Entry: ${entryPrice}
Stop Loss: ${stopLoss}
Take Profit: ${takeProfit}

[LAST 10 CANDLES BEFORE STOP LOSS]:
${JSON.stringify(recentCandles)}

Analyze the failure. Was the original reasoning flawed? Did we buy into resistance? Was it just market noise?
Provide a concise, 1-2 sentence post-mortem explanation. Do not use markdown.`;

        const reflection = await llmText({ prompt, effort: "low", maxTokens: 2048 });
        if (reflection) {
          finalAiSummary = `${signal.ai_summary}\n\n[POST-MORTEM]: ${reflection}`;
          console.log(`[Post-Mortem] Generated reflection: ${reflection}`);
        }
      } catch (err: any) {
        console.error(`[Post-Mortem] Error generating reflection for ${symbol}: ${err.message}`);
      }
    }

    // 4. The Ledger Update
    if (outcome) {
      const { error: updateError } = await supabase
        .from("trade_opportunities")
        .update({
          status: outcome,
          r_multiple: rMultiple,
          ai_summary: finalAiSummary,
          closed_at: closedAt
        })
        .eq("id", signal.id);

      if (!updateError) {
        results.push({ id: signal.id, outcome, rMultiple });
        
        await insertAuditLog(supabase, {
          actor_type: "SYSTEM",
          action: "OUTCOME_RESOLVED",
          entity_type: "trade_opportunity",
          entity_id: signal.id,
          payload_json: { outcome, r_multiple: rMultiple, closed_at: closedAt }
        });
      }
    }
  }

  return new Response(JSON.stringify({ ok: true, resolved: results, analyst }), { headers: { "content-type": "application/json" } });
});
