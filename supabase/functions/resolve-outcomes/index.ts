import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "npm:@supabase/supabase-js@2.108.2";
import { insertAuditLog } from "../../../packages/core/audit.ts";
import { barsFromPtiRows } from "../../../packages/backtest/data.ts";
import { scoreManaged, scoreOpportunity, timeframeMs, type LiveScore } from "../../../packages/backtest/live-scoring.ts";
import { llmText, hasLlmKey } from "../../../packages/core/llm/index.ts";
import { resolveProposal, type OutcomeBar } from "../../../packages/strategy/analyst-outcome.ts";
import { safeEqual } from "../../../packages/core/auth.ts";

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

// Daily rule signals live up to 60 bars (about 85 calendar days for markets closed at weekends).
const SCORE_WINDOW_DAYS = 120;
const MAX_BARS = 5000;

/**
 * Also score each signal under the managed-exit policy (50% at TP1, rest to breakeven) and store
 * it in managed_r / managed_exit_reason, for comparison with the track record. Off by default:
 * those columns come from migration invest_19, which must be applied before turning this on.
 */
const SCORE_MANAGED_EXIT = (Deno.env.get("SCORE_MANAGED_EXIT") ?? "").toLowerCase() === "true";

/**
 * Scores published signals (invest.trade_opportunities) once each with the backtest harness's
 * fill and exit model and per-symbol costs (packages/backtest/live-scoring.ts). Every signal that
 * was published (published_at set) is scored, whatever its status became later: agents mark
 * their own signals EXPIRED, REJECTED or WON during revalidation, and those still get a real
 * outcome. Signals with live broker legs are left to the position manager.
 */
async function scoreSignals(supabase: any): Promise<{ scored: number; pending: number; errors: number }> {
  const since = new Date(Date.now() - SCORE_WINDOW_DAYS * 86_400_000).toISOString();
  const { data: rows, error } = await supabase
    .from("trade_opportunities")
    .select("id, symbol, side, timeframe, created_at, entry_plan_json, stop_plan_json, take_profit_json, confidence, ai_summary, status")
    .is("scored_at", null)
    .or("published_at.not.is.null,edge_shadow.eq.true")
    .gte("created_at", since)
    .order("created_at", { ascending: true })
    .limit(500);
  if (error) throw new Error(error.message);

  const groups = new Map<string, any[]>();
  for (const r of rows ?? []) {
    const key = `${r.symbol}|${(r.timeframe ?? "30m").toLowerCase()}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }

  let scored = 0;
  let pending = 0;
  let errors = 0;
  const now = new Date();
  for (const [key, group] of groups) {
    const [symbol, tf] = key.split("|");
    // Three bars before the first signal: the replay needs the last bar CLOSED before the signal
    // (its reference price), and that is two bars back when the signal lands early in a bar.
    const from = new Date(Date.parse(group[0].created_at) - 3 * timeframeMs(tf)).toISOString();
    const { data: raw, error: barsError } = await supabase
      .from("market_data_pti")
      .select("ts, o, h, l, c, revision")
      .eq("symbol", symbol).eq("timeframe", tf)
      .gte("ts", from)
      .order("ts", { ascending: true })
      .limit(MAX_BARS);
    if (barsError) {
      console.error(`[Outcomes] bars for ${key}: ${barsError.message}`);
      errors++;
      continue;
    }
    // FIRST revision: the bars as the agents saw them.
    const bars = barsFromPtiRows(raw ?? [], "FIRST");

    for (const sig of group) {
      const { data: legs } = await supabase
        .from("user_trades").select("id")
        .eq("opportunity_id", sig.id)
        .in("status", ["OPEN", "PENDING", "VPS_PENDING", "VPS_PROCESSING"])
        .limit(1);
      if (legs && legs.length > 0) {
        pending++;
        continue;
      }

      const score = scoreOpportunity(sig, bars, now);
      if (!score) {
        pending++;
        continue;
      }

      let aiSummary = sig.ai_summary;
      if (score.status === "LOST" && score.filled_at && hasLlmKey()) aiSummary = await postMortem(sig, score, bars).catch(() => sig.ai_summary);

      // Comparison only: never changes status or r_multiple. Null if it is somehow not final yet.
      const managed = SCORE_MANAGED_EXIT
        ? scoreManaged(sig, bars, now) ?? { managed_r: null, managed_exit_reason: null }
        : null;

      const { error: upError } = await supabase.from("trade_opportunities").update({
        ...(managed ?? {}),
        status: score.status,
        r_multiple: score.r_multiple,
        gross_r: score.gross_r,
        cost_r: score.cost_r,
        filled_at: score.filled_at,
        fill_price: score.fill_price,
        exit_price: score.exit_price,
        exit_reason: score.exit_reason,
        closed_at: score.closed_at,
        scored_at: now.toISOString(),
        ai_summary: aiSummary,
      }).eq("id", sig.id).is("scored_at", null);
      if (upError) {
        console.error(`[Outcomes] update ${sig.id}: ${upError.message}`);
        errors++;
        continue;
      }
      scored++;
      await insertAuditLog(supabase, {
        actor_type: "SYSTEM",
        action: "OUTCOME_RESOLVED",
        entity_type: "trade_opportunity",
        entity_id: sig.id,
        payload_json: { symbol, timeframe: tf, ...score, ...(managed ?? {}) },
      });
    }
  }
  if (scored > 0) console.log(`[Outcomes] scored ${scored} signal(s), ${pending} pending`);
  return { scored, pending, errors };
}

/** One- or two-sentence reflection on a losing trade, appended to its summary. */
async function postMortem(sig: any, score: LiveScore, bars: { t: string }[]): Promise<string> {
  const exitIdx = bars.findIndex((b) => b.t === score.closed_at);
  const recent = bars.slice(Math.max(0, exitIdx - 9), exitIdx + 1);
  const prompt = `You are a Post-Mortem AI for an algorithmic trading desk.
A ${sig.side} trade on ${sig.symbol} lost ${score.r_multiple}R (exit: ${score.exit_reason}).

[ORIGINAL AI REASONING]:
${sig.ai_summary}

[TRADE]: entry ${score.fill_price}, stop ${sig.stop_plan_json?.stop}, target ${sig.take_profit_json?.tp}, exit ${score.exit_price}

[LAST BARS UP TO THE EXIT]:
${JSON.stringify(recent)}

Was the original reasoning flawed, the stop too tight for normal noise, or was it ordinary variance? Answer in 1-2 sentences, no markdown.`;
  const reflection = await llmText({ prompt, effort: "low", maxTokens: 1024 });
  return reflection ? `${sig.ai_summary}\n\n[POST-MORTEM]: ${reflection}` : sig.ai_summary;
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
    (await safeEqual(authHeader, `Bearer ${key}`)) ||
    Boolean(cronSecretHeader && cronSecretEnv && await safeEqual(cronSecretHeader, cronSecretEnv));

  if (!isAuthorized) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { "Content-Type": "application/json" } });
  }
  
  const supabase = createClient(url, key, { db: { schema: 'invest' } });

  // Managed-analyst proposals are scored first, independently of the signals below.
  const analyst = await resolveAnalystProposals(supabase).catch((e: any) => ({ resolved: 0, filled: 0, error: String(e?.message ?? e) }));

  const signals = await scoreSignals(supabase).catch((e: any) => ({ scored: 0, pending: 0, error: String(e?.message ?? e) }));
  return new Response(JSON.stringify({ ok: true, signals, analyst }), { headers: { "content-type": "application/json" } });
});
