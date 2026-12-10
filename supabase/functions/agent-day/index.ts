import { createClient, SupabaseClient } from "npm:@supabase/supabase-js@2.108.2";
import { isInternalRequest } from "../_shared/auth.ts";
import { fetchWithTimeout } from "../_shared/http.ts";
import { getModelName, OPENAI_TIMEOUT_MS } from "../../../packages/core/ai.ts";
import { internalAgentHeaders } from "../../../packages/core/internal.ts";
import { resolveAiDirection, tryNormalizeSide } from "../../../packages/core/side.ts";
import { pointValueUsdPerLot } from "../../../packages/core/instruments.ts";
import { validateStopLoss } from "../../../packages/risk/sizing.ts";
import { fetchPaperBars, Bar, placePaperOrder, makeClientOrderId } from "../../../packages/execution/index.ts";
import { sma, rsi, detectRegime } from "../../../packages/strategy/index.ts";
import { insertAuditLog } from "../../../packages/core/audit.ts";
import { isMarketOpen, isCrypto, isUsEquity, isAsianOrPacificAsset } from "../../../packages/core/market.ts";
import { netEdge, transactionCost, slippage } from "../../../packages/strategy/index.ts";
import { getContextSnapshot, LogicContext, calculatePivotPoints, computeLiquiditySweepScore, calculateInstitutionalTradingCentralLevels, computeQuantitativeConfidenceScore } from "../../../packages/strategy/indicators.ts";
import { validateGlobalSignal, validateCentralBankIntervention, validateAccountStopBounds, solveAccountCompliantEntry, fetchMasterRiskSettings, ASSET_CONTRACT_SIZES } from "../../../packages/strategy/agent-risk.ts";
import { fetchAllMacroEvents, generateMacroContext, fetchRealtimeNews, detectCentralBankEvent, detectUpcomingFedEvent, computeMacroConfidenceBoost, fetchETFFlowSentiment } from "../../../packages/core/news.ts";
import { isAutoTradingEnabled, getTradingSymbols } from "../../../packages/core/settings.ts";

const MIN_DISTANCES: Record<string, number> = {
  XAGUSD: 0.30, XAUUSD: 2.00, UKOIL: 0.30, USOIL: 0.30, BTCUSD: 150, ETHUSD: 15.0,
  EURUSD: 0.0010, GBPUSD: 0.0010, USDJPY: 0.15, US30: 30, NAS100: 30, SPX500: 15,
  AUDUSD: 0.0010, NZDUSD: 0.0020, EURJPY: 0.15, GBPJPY: 0.15,
  JP225: 150, GER30: 25, AAPL: 1.50, MSFT: 2.00, NVDA: 1.50, AMZN: 1.50, TSLA: 2.50, META: 3.00, GOOGL: 1.50,
};

import { revalidateOpportunity } from "../../../packages/strategy/revalidation.ts";

import { sizeWithRiskCaps } from "../../../packages/risk/index.ts";
import { z } from "npm:zod@4.4.3";

async function hashBar(b: Bar) {
  const str = `${b.t}|${b.o}|${b.h}|${b.l}|${b.c}|${b.v}`;
  const buf = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(str),
  );
  return Array.from(new Uint8Array(buf))
    .map((n) => n.toString(16).padStart(2, "0"))
    .join("");
}

async function saveBars(
  supabase: SupabaseClient,
  symbol: string,
  timeframe: string,
  bars: Bar[],
) {
  for (const b of bars) {
    const hash = await hashBar(b);
    const { data: existing } = await supabase
      .from("market_data_pti")
      .select("hash, revision")
      .eq("symbol", symbol)
      .eq("timeframe", timeframe.toLowerCase())
      .eq("ts", b.t)
      .order("revision", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (existing && existing.hash === hash) continue;

    const revision = existing ? existing.revision + 1 : 0;
    await supabase.from("market_data_pti").insert({
      symbol,
      timeframe: timeframe.toLowerCase(),
      ts: b.t,
      o: b.o,
      h: b.h,
      l: b.l,
      c: b.c,
      v: b.v,
      revision,
      hash,
    });
  }
}

async function pingHFTDirector(symbol: string, bias: string, _customSupabase?: any) {
  // Deprecated: Raw HFT bias injection is disabled to prevent unmanaged MT5 EA micro-scalps.
  // All trades must flow through structured trade_opportunities and PAMM execution.
  console.log(`[Hive Mind] (Deprecate HFT Bias) Detected ${symbol} bias: ${bias}`);
}

// Shape of the `approve_trade` tool arguments returned by the Responses API.
// Prices must be finite positive numbers; anything else is treated as a no-trade.
const PositivePrice = z.number().positive();
const TradeEvaluationSchema = z.looseObject({
  thought_process: z.string().nullish(),
  rationale: z.string().nullish(),
  confidence_score: z.number().min(0).max(100),
  recommended_direction: z.string(),
  direction: z.string().nullish(),
  structural_confirmation: z.string().nullish(),
  market_structure: z.string().nullish(),
  strategy_applied: z.string().nullish(),
  suggested_entry_price: PositivePrice,
  suggested_stop_loss: PositivePrice,
  take_profit_1: PositivePrice,
  take_profit_2: PositivePrice,
  order_type: z.string().nullish(),
  entry_price: PositivePrice.nullish(),
  stop_loss: PositivePrice.nullish(),
  take_profit: PositivePrice.nullish(),
});

const RejectTradeArgsSchema = z.looseObject({
  thought_process: z.string().nullish(),
  rejection_math_proof: z.string().nullish(),
  reason: z.string().nullish(),
});


function noTradeEvaluation(reason: string) {
  return {
    recommended_direction: "NONE",
    market_structure: "NONE",
    strategy_applied: "NONE",
    thought_process: reason,
    institutional_rationale: { directional_bias: reason },
    confidence_score: 0
  } as any;
}

async function evaluateOpportunity(symbol: string, snapshot: LogicContext & { agent_context?: any[] }, timeframe: string, historicalMemory: string) {
  const openaiKey = Deno.env.get("OPENAI_API_KEY");
  if (!openaiKey) throw new Error("No OpenAI key found");

  const headers = {
    "Authorization": `Bearer ${openaiKey}`,
    "Content-Type": "application/json"
  };

  console.log(`[Responses API] Submitting ${symbol} analysis...`);
  
  const body = {
    model: getModelName(),
    max_output_tokens: 2500,
    input: `Evaluate the raw market data for ${symbol} on the ${timeframe} timeframe at current price ${snapshot.current_price} and autonomously originate the highest probability trade setup, if any. Return the required execution profile using the provided tools.
    
CRITICAL RULES:

0. TOP-DOWN MACRO TIDE & BIDIRECTIONAL ORDER OF OPERATIONS (CRITICAL PRIORITY):
   - STEP 1 (HTF Macro Tide & Bias): Inspect snapshot.htf_trend, snapshot.mtfa_trend, snapshot.htf_pivot, and snapshot.agent_context.
     * If HTF 1D/4H trend is BEARISH: You MUST actively hunt for SHORT setups. Focus on Resistance Pullback SELL LIMITS at snapshot.bearish_fvg_50pct, snapshot.bearish_ob_50pct, 50/200 EMA, or Daily Resistance 1 / VAH. Do NOT stay flat searching only for long mean-reversions.
     * If HTF 1D/4H trend is BULLISH: You MUST actively hunt for LONG setups. Focus on Support Pullback BUY LIMITS at snapshot.bullish_fvg_50pct, snapshot.bullish_ob_50pct, 50/200 EMA, or Daily Support 1 / VAL.
     * If HTF trend is CHOP: Apply the Range-Bound Mean Reversion Playbook (Rule 9).
   - STEP 2 (Intraday Pivot Regime): If Current Price > htf_pivot, your default intraday regime is BULLISH. If Current Price < htf_pivot, your default intraday regime is BEARISH.
   - STEP 3 (Indicator Confluence): Check MACD, MACD divergence (snapshot.macd_divergence), RSI divergence (snapshot.rsi_divergence), and moving averages (ema_50 and ema_200). For trend breakouts, ensure MACD agrees with direction. For Range Boundary Fades, MACD histogram exhaustion / divergence confirms the fade.

1. PIVOT DIRECTIONAL BIAS & RANGE TRADING:
   - For TREND-FOLLOWING setups: You MUST align direction with the Pivot Regime (Long only if Price > Pivot; Short only if Price < Pivot).
   - For RANGE-BOUND / MEAN-REVERSION setups (Rule 9): You are explicitly authorized to fade the range boundaries (Long at Support 1 / Value Area Low with Target at POC/Pivot; Short at Resistance 1 / Value Area High with Target at POC/Pivot).
2. TARGETS (ASYMMETRIC RISK): If originating a LONG trade, target the second liquidity pool (Resistance 2 or VWAP Upper 2) or POC/VAH for range trades to ensure high R:R (>= 1.70 on Target 2). If originating a SHORT trade, target Support 2 or VWAP Lower 2 or POC/VAL.
3. INVALIDATION (BAR-CLOSE STOP LOSS & SAFE STOPS):
   - Trading Central Methodology: Invalidation / Stop Loss is managed at the confirmed CLOSE of a 30-minute bar. Price may temporarily wick beyond the pivot/stop without invalidating the preferred scenario.
   - Stop loss MUST be placed safely outside the ATR buffer (>= 1.0x ATR) and behind major HTF structural pivots/range wicks.
4. CONFLICT RESOLUTION: If indicators are completely conflicting and neither a trend breakout nor a clear range boundary test is present, invoke 'reject_trade' to stay flat.
5. PIVOT BREAKS: A sharp high-volume break through the pivot is a trend transition, not a pullback.
6. REQUIRED PARAMETERS: You MUST provide a numeric suggested_entry_price, suggested_stop_loss, and suggested_take_profit for ANY trade setup. Do not return nulls for these fields.
7. ASYMMETRIC R:R & ADAPTIVE LIMIT ORDERS (NEVER REJECT SOLELY FOR LOW R:R AT MARKET):
   - Trading Central requires a minimum Risk/Reward ratio of 1:1.70 calculated using Target 2 (TP2).
   - If market structure and directional bias are strong (A-Tier/S-Tier) but current market price yields R:R < 1.70 at market, DO NOT REJECT. Instead, calculate and issue a BUY LIMIT (at snapshot.bullish_fvg_50pct / 50 EMA / Session VWAP) or SELL LIMIT (at snapshot.bearish_fvg_50pct / 50 EMA / Session VWAP) to guarantee an institutional R:R >= 1.75.
8. HIGH-LEVERAGE ASSETS (VOLATILITY): Indices (US30, NAS100, SPX500, GER30) and Metals (XAGUSD, XAUUSD) have massive volatility wicks. You MUST use wider structural stops for these assets to survive normal market noise.
9. REGIME-ADAPTIVE STRATEGY ROUTING (RANGE-BOUND MEAN-REVERSION PLAYBOOK):
   - When trend_alignment is 'CHOP', ADX < 20, or volume_regime === 'ANEMIC': MOMENTUM_BREAKOUT is strictly forbidden. You MUST switch to the Institutional Range-Bound Playbook:
     * RANGE LONG (Mean-Reversion): When price tests Support 1, Value Area Low (val_price), or sweeps Session Low with a rejection candle, originate a 'RANGE_BOUNDARY_FADE' or 'MEAN_REVERSION' BUY LIMIT/MARKET. Stop loss placed safely below the swing low wick (>= 1.0x ATR or below S1), Target 1 at POC (poc_price) / Session VWAP, Target 2 at VAH (vah_price) / Resistance 1 (R:R >= 1.75).
     * RANGE SHORT (Mean-Reversion): When price tests Resistance 1, Value Area High (vah_price), or sweeps Session High with a rejection candle, originate a 'RANGE_BOUNDARY_FADE' or 'MEAN_REVERSION' SELL LIMIT/MARKET. Stop loss placed safely above the swing high wick (>= 1.0x ATR or above R1), Target 1 at POC (poc_price) / Session VWAP, Target 2 at VAL (val_price) / Support 1 (R:R >= 1.75).
10. PROXIMITY & BOUNDARY REJECTION SCALPS: Do not reject a trade for being close to resistance/support if a clear candlestick rejection pinbar, engulfing, harami, or piercing pattern is present. Originate a 'BOUNDARY_REJECTION_SCALP' with tight SL behind the boundary wick and target at Pivot / VWAP.
11. VOLATILITY-NORMALIZED DISTANCE CHECKS (DYNAMIC ATR SCALING):
    - For ALL asset classes (Forex, Indices, Crypto, Commodities, Equities): Minimum structural breathing room is calculated dynamically against ATR as: Distance >= 0.20x ATR(14) (or >= 0.02% on indices).
    - If price distance to the level exceeds 0.20x ATR, there IS sufficient structural breathing room. Do NOT reject on distance if this condition is met.
12. SMART MONEY ORDER FLOW & DISCRETE SMC LIQUIDITY ZONES:
    - DISCRETE SMC MIDPOINTS: If snapshot.bullish_fvg_50pct or snapshot.bullish_ob_50pct is present during an uptrend, anchor your Pullback Buy Limit directly to that level. If snapshot.bearish_fvg_50pct or snapshot.bearish_ob_50pct is present during a downtrend, anchor your Pullback Sell Limit directly to that level.
    - VWAP PULLBACKS: In a BULLISH regime, optimal long entries occur when price is testing Session VWAP, POC, or bouncing off the lower VWAP band (lower1). In a BEARISH regime, optimal short entries occur when price is testing Session VWAP, POC, or rejecting the upper VWAP band (upper1). Do NOT chase longs at EXTREME_OVERBOUGHT (> upper2) or shorts at EXTREME_OVERSOLD (< lower2).
    - BREAKOUT VOLUME REQUIREMENT: For MOMENTUM_BREAKOUT or Stop orders (Buy Stop / Sell Stop), you MUST verify that volume_surge is true or volume_ratio >= 1.4. If volume is LOW or ANEMIC, reject the breakout as a false trap or place a LIMIT order pullback at the POC (poc_price) / HVN (nearest_hvn).
    - VALUE AREA ACCEPTANCE: When price is within the Value Area (in_value_area: true), expect mean reversion toward POC. Trend continuations require acceptance outside VAH/VAL on expanding volume.
13. SESSION KILLZONES & ASIAN RANGE SWEEPS:
    - If asian_sweep === 'SWEPT_HIGH' during London or NY Open Killzone, evaluate an 'ASIAN_RANGE_SWEEP' short reversal targeting Asian Low / VAL.
    - If asian_sweep === 'SWEPT_LOW', evaluate an 'ASIAN_RANGE_SWEEP' long reversal targeting Asian High / VAH.
14. CHARTIST PATTERNS, DIVERGENCES & UNFILLED GAPS (TRADING CENTRAL METHODOLOGY):
    - If snapshot.trend_channel is present (ASCENDING_CHANNEL / DESCENDING_CHANNEL / HORIZONTAL_CHANNEL), respect channel boundaries (buy lower boundary, sell upper boundary).
    - If snapshot.chart_pattern is detected (TRIANGLES, WEDGES, DOUBLE TOPS/BOTTOMS, HEAD & SHOULDERS), align execution with pattern breakout/reversal target (+10 confidence).
    - If snapshot.rsi_divergence or snapshot.macd_divergence is 'REGULAR_BULLISH' or 'REGULAR_BEARISH', treat it as institutional exhaustion / reversal confirmation (+10 confidence).
    - If snapshot.rsi_divergence or snapshot.macd_divergence is 'HIDDEN_BULLISH' or 'HIDDEN_BEARISH', treat it as trend continuation confirmation (+5 confidence).
    - If snapshot.has_unfilled_gap is true, prioritize the unfilled gap level (snapshot.unfilled_gap_target) as a primary institutional liquidity magnet (Target 1).
15. 20-BAR ANTICIPATION HORIZON & TIME-TO-LIVE (TTL):
    - All 30m intraday setups are strictly valid for a maximum horizon of 20 periods (10 hours).
    - If current market price gives R:R < 1.70 to Target 2, do NOT reject: calculate a pullback Limit Order at the nearest structural level to enforce an institutional >= 1:1.75 R:R.
16. INTERMARKET DOLLAR & COMMODITY DIRECTIVE (GOLD & METALS MACRO MANDATE):
    - Gold (XAUUSD) and Silver (XAGUSD) are strongly inversely correlated with US 10-Year Real Yields and the US Dollar Index (DXY).
    - If snapshot.agent_context, macro headlines, or HTF trend reflect a strong USD or hawkish Fed speeches, LONG setups on XAUUSD/XAGUSD are STRICTLY FORBIDDEN. You MUST evaluate Resistance Pullback SELL LIMITS (at bearish_fvg_50pct / 50 EMA / VWAP Upper) or stay flat.
17. SUPPORT / RESISTANCE (S/R) FLIP CONFLUENCE:
    - If snapshot.sr_flip is present with type === 'BULLISH_SR_FLIP' and holding_confirmed === true: A prior resistance level has broken out and is now holding as institutional support. Anchor Buy Limit / Pullback entries to snapshot.sr_flip.flip_level (+10 confidence bonus).
    - If snapshot.sr_flip is present with type === 'BEARISH_SR_FLIP' and holding_confirmed === true: A prior support level has broken down and is now acting as institutional resistance. Anchor Sell Limit / Pullback entries to snapshot.sr_flip.flip_level (+10 confidence bonus).
18. CONFIDENCE CALIBRATION (CRITICAL):
    - A confidence score of 100 is STATISTICALLY IMPOSSIBLE in trading. Do not ever output a confidence of 100.
    - S-Tier (90-95): High-conviction multi-confluence setup (Regime + S/R + Momentum).
    - A-Tier (80-89): Strong setup, clear structure.
    - B-Tier (70-79): Valid setup but counter-trend or near major chop zone.

Historical Memory:
${historicalMemory || "None"}

Current Market Context:
${JSON.stringify(snapshot, null, 2)}`,
    tools: [
      {
        type: "function",
        name: "approve_trade",
        description: "Submit this action when the trade meets all criteria and confluence.",
        parameters: {
          type: "object",
          properties: {
            thought_process: { type: "string", description: "Step-by-step reasoning for the approval. You MUST calculate your R:R before filling in the execution parameters. You MUST verify that the suggested_entry_price exactly matches the chosen structural or SMC zone." },
            confidence_score: { type: "number", description: "Score 0-95 (Max 95, S-Tier = 90-95. A confidence of 100 is statistically impossible in trading)" },
            recommended_direction: { type: "string", enum: ["LONG", "SHORT", "REQUIRE_LTF_DRILLDOWN"] },
            structural_confirmation: { type: "string" },
            market_structure: { type: "string" },
            strategy_applied: { type: "string" },
            suggested_entry_price: { type: "number" },
            suggested_stop_loss: { type: "number" },
            take_profit_1: { type: "number", description: "Target 1 (e.g., S1 or R1 or POC)" },
            take_profit_2: { type: "number", description: "Target 2 (e.g., S2 or R2 or VAH/VAL)" },
            rationale: { type: "string" },
            order_type: { type: "string" },
            direction: { type: "string" },
            entry_price: { type: "number" },
            stop_loss: { type: "number" },
            take_profit: { type: "number" }
          },
          required: [
            "thought_process", "confidence_score", "recommended_direction", "structural_confirmation",
            "market_structure", "strategy_applied", "suggested_entry_price", "suggested_stop_loss",
            "take_profit_1", "take_profit_2", "rationale"
          ]
        }
      },
      {
        type: "function",
        name: "reject_trade",
        description: "Submit this action when the trade contradicts macro bias or is technically weak.",
        parameters: {
          type: "object",
          properties: {
            thought_process: { type: "string", description: "Step-by-step reasoning for the rejection. You MUST explicitly state why the MACRO SENSITIVITY (Rule 4) override did not apply before rejecting." },
            rejection_math_proof: { type: "string", description: "You MUST calculate the boundary percentage and ATR distance step-by-step here BEFORE outputting the reason. Distance >= 0.20x ATR (or >= 0.02% on indices) represents valid structural room. Do NOT output a lazy INFLECTION_POINT_WAIT without proving the math first." },
            distance_to_level_percent: { type: "number", description: "The calculated percentage distance from the current price to the nearest Fib/Structural level. Must be calculated BEFORE invoking INFLECTION_POINT_WAIT." },
            reason: { type: "string" }
          },
          required: ["thought_process", "rejection_math_proof", "distance_to_level_percent", "reason"]
        }
      }
    ],
    tool_choice: "required",
    parallel_tool_calls: false
  };

  let responseData: any = null;
  let lastError: any = null;
  const maxRetries = 1;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const responseRes = await fetchWithTimeout("https://api.openai.com/v1/responses", {
        method: "POST",
        headers,
        body: JSON.stringify(body)
      }, OPENAI_TIMEOUT_MS);
      responseData = await responseRes.json();
      if (responseData.error) {
        throw new Error(`Responses API Error: ${responseData.error.message}`);
      }
      lastError = null;
      break;
    } catch (err: any) {
      lastError = err;
      console.warn(`[Responses API] Attempt ${attempt + 1}/${maxRetries + 1} failed for ${symbol}: ${err.message}`);
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      }
    }
  }

  if (lastError || !responseData) {
    throw lastError || new Error("Failed to obtain response from Responses API after retries");
  }

  const output = responseData.output;
  if (!output || output.length === 0) {
    throw new Error("No output returned from Responses API");
  }

  // Look for a function_call in the output array
  const toolCall = output.find((item: any) => item.type === "function_call");

  if (!toolCall) {
    throw new Error(`No tool call returned from AI. Full output: ${JSON.stringify(output)}`);
  }

  console.log(`[Responses API] Tool called: ${toolCall.name}`);
  let rawArgs: unknown;
  try {
    rawArgs = JSON.parse(toolCall.arguments);
  } catch (parseErr: any) {
    // Truncated/invalid tool output is never "repaired": no trade.
    console.warn(`[Responses API] Tool arguments for ${symbol} are not valid JSON (${parseErr.message}). Treating as no-trade.`);
    return noTradeEvaluation(`AI output rejected: tool arguments were not valid JSON (${parseErr.message}).`);
  }

  if (toolCall.name === "reject_trade") {
    const rejectParsed = RejectTradeArgsSchema.safeParse(rawArgs);
    const args: any = rejectParsed.success ? rejectParsed.data : {};
    const mathProof = args.rejection_math_proof ? `\n[Math Proof]: ${args.rejection_math_proof}` : "";
    return {
      recommended_direction: "NONE",
      market_structure: "NONE",
      strategy_applied: "NONE",
      thought_process: args.thought_process || args.reason || args.rationale || JSON.stringify(args),
      institutional_rationale: { directional_bias: (args.reason || "AI rejected the setup") + mathProof },
      confidence_score: 0
    };
  }

  if (toolCall.name === "approve_trade") {
      const parsed = TradeEvaluationSchema.safeParse(rawArgs);
      if (!parsed.success) {
        const issues = parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
        console.warn(`[Responses API] approve_trade output for ${symbol} failed schema validation: ${issues}`);
        return noTradeEvaluation(`AI output rejected: approve_trade arguments failed validation (${issues}).`);
      }
      const args: any = parsed.data;
      const direction = resolveAiDirection(args.direction, args.recommended_direction);
      if (!direction) {
        return noTradeEvaluation(`AI output rejected: invalid or contradictory direction (direction=${JSON.stringify(args.direction)}, recommended_direction=${JSON.stringify(args.recommended_direction)}).`);
      }
      const thought = args.thought_process || args.rationale || args.reasoning || "Intraday setup evaluated";
      return {
        thought_process: thought,
        market_structure: args.market_structure,
        recommended_direction: direction,
        strategy_applied: args.strategy_applied,
        execution_parameters: {
          entry_type: args.order_type,
          suggested_entry_price: args.entry_price || args.suggested_entry_price,
          suggested_stop_loss: args.stop_loss || args.suggested_stop_loss,
          suggested_take_profit: args.take_profit_2 || args.take_profit || args.take_profit_1,
          take_profit_1: args.take_profit_1,
          take_profit_2: args.take_profit_2
        },
        confidence_score: args.confidence_score,
        institutional_rationale: {
          directional_bias: thought,
          execution_trigger: "",
          invalidation_point: "",
          take_profit_target: "",
          fundamental_alignment: ""
        }
      };
    }
  throw new Error(`Unexpected tool call: ${toolCall.name}`);
}



/**
 * Research run generates simple trade opportunities for one or more symbols.
 *
 * Query parameters:
 * - `symbols`   Comma-separated stock symbols (default AAPL)
 * - `timeframe` 1D or 1H (default 1D)
 * - `model_id`  Optional model identifier (for audit)
 * - `model_version` Optional model version (for audit)
 */
Deno.serve(async (req) => {
  const { searchParams } = new URL(req.url);
  const isCron = req.method === "POST";
  let reqBody = {};
  if (req.method === "POST" && req.headers.get("content-type")?.includes("application/json")) {
    try {
      reqBody = await req.json();
    } catch (e) {}
  }
  const isManual = (reqBody as any).is_manual === true || searchParams.get("is_manual") === "true";
  const timeframe = (reqBody as any).timeframe ?? searchParams.get("timeframe") ?? (isCron ? "30m" : "30m");
  const modelId = searchParams.get("model_id") ?? undefined;
  const modelVersion = searchParams.get("model_version") ?? undefined;
  const newsContext = searchParams.get("news") ?? undefined;
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

  if (!url || !key) {
    return new Response(
      JSON.stringify({ ok: false, error: "missing env" }),
      { status: 500, headers: { "content-type": "application/json" } },
    );
  }

  // Internal callers only: service-role bearer, cron secret or webhook secret.
  if (!isInternalRequest(req)) {
    return new Response(
      JSON.stringify({ ok: false, error: "Unauthorized" }),
      { status: 401, headers: { "content-type": "application/json" } },
    );
  }
  
  const supabase = createClient(url, key, {
    auth: { persistSession: false },
    global: { headers: { Authorization: `Bearer ${key}` } },
  });

  const masterRisk = await fetchMasterRiskSettings(supabase);
  const livePortfolioCapital = masterRisk.portfolioCapital;
  const liveRiskPerTradePct = masterRisk.riskPerTradePct;

  const dbSymbols = await getTradingSymbols(supabase);
  const isExplicitSymbolRequest = !!((reqBody as any).symbols || searchParams.get("symbols"));
  const defaultParetoSymbols = "BTCUSD,ETHUSD,XAUUSD,XAGUSD,USOIL,UKOIL,US30";
  const symbolsParam =
    (reqBody as any).symbols?.join(",") || searchParams.get("symbols") || Deno.env.get("RESEARCH_SYMBOLS") || defaultParetoSymbols;
  const symbols = isExplicitSymbolRequest
    ? symbolsParam.split(",").map((s: string) => s.trim()).filter(Boolean)
    : (dbSymbols && dbSymbols.length > 0 ? dbSymbols : symbolsParam.split(",").map((s: string) => s.trim()).filter(Boolean));

  // Institutional Opportunity-Ranked Asset Sorting (Session-Aware Killzone Scheduling):
  // Dynamically prioritize assets with peak liquidity and volatility for the current market session
  const utcHour = new Date().getUTCHours();
  let sessionPriorityList: string[];
  
  if (utcHour >= 12 && utcHour <= 21) {
    // New York Session (12:00 - 21:00 UTC) -> US Indices, Metals, WTI Oil, Crypto
    sessionPriorityList = ['US30', 'XAUUSD', 'XAGUSD', 'USOIL', 'BTCUSD', 'ETHUSD', 'UKOIL'];
  } else if (utcHour >= 7 && utcHour < 12) {
    // London Session (07:00 - 12:00 UTC) -> Metals, Brent Oil, WTI Oil, Crypto, US30
    sessionPriorityList = ['XAUUSD', 'XAGUSD', 'UKOIL', 'USOIL', 'BTCUSD', 'ETHUSD', 'US30'];
  } else {
    // Asian / Tokyo Session (22:00 - 07:00 UTC) -> 24/7 Crypto, Metals, US30
    sessionPriorityList = ['BTCUSD', 'ETHUSD', 'XAUUSD', 'XAGUSD', 'US30'];
  }

  symbols.sort((a: any, b: any) => {
    const aOpen = isMarketOpen(a);
    const bOpen = isMarketOpen(b);
    if (aOpen && !bOpen) return -1;
    if (!aOpen && bOpen) return 1;

    const aIdx = sessionPriorityList.indexOf(a);
    const bIdx = sessionPriorityList.indexOf(b);
    const aRank = aIdx !== -1 ? aIdx : 999;
    const bRank = bIdx !== -1 ? bIdx : 999;
    return aRank - bRank;
  });

  async function runPipeline(sendEvent: (data: any) => void) {
      const results: any[] = [];
      const rejections: any[] = [];
      
      try {
        console.log(`[Research Run] Starting pipeline for symbols: ${symbols.join(", ")}`);
        sendEvent({ type: 'progress', message: `Starting analysis pipeline for: ${symbols.join(", ")}` });
        
        // Guard: Volatility Lockout (Scoped to target symbols, bypassed on manual audit)
        if (!isManual) {
          const { data: lockout } = await supabase
            .from("market_context")
            .select("id, symbol")
            .eq("macro_bias", "VOLATILITY_LOCKOUT")
            .in("symbol", symbols)
            .gt("expires_at", new Date().toISOString())
            .limit(1);

          if (lockout && lockout.length > 0) {
            console.log(`[Research Run] VOLATILITY LOCKOUT active for ${lockout[0].symbol} — skipping technical analysis to avoid fundamental chaos`);
            sendEvent({ type: 'progress', message: `[Guard] VOLATILITY LOCKOUT active for ${lockout[0].symbol} — skipping technical evaluation.` });
            return { opportunities: [], rejections: [{ symbol: lockout[0].symbol, reason: "VOLATILITY_LOCKOUT active", layer: "Macro" }] };
          }
        }
        
        let allEvents = null;
        if (!newsContext) {
          sendEvent({ type: 'progress', message: `[Macro Oracle] Reading global economic calendar from Central Oracle...` });
          const { data: oracleData } = await supabase.from("system_settings").select("value").eq("key", "macro_oracle_context").single();
          if (oracleData && oracleData.value) {
            allEvents = oracleData.value;
          } else {
            allEvents = await fetchAllMacroEvents(); // Fallback
          }

          if (allEvents && allEvents.length > 0) {
            // ==========================================
            // MACRO EVENT BREAKER (Limit Order Protection)
            // ==========================================
            const nowMs = Date.now();
            const thirtyMins = 30 * 60 * 1000;
            const imminentHighImpactEvents = allEvents.filter((e: any) => {
               const eventTime = new Date(e.date).getTime();
               const timeDiff = eventTime - nowMs;
               return e.impact === "High" && timeDiff > 0 && timeDiff <= thirtyMins;
            });

            // --- MANUAL TRADING PAUSE ---
            // User requested to pause all functions that can stop or kill live/pending trades.
            // Temporarily disabling the Macro Breaker limit-order cancellation.
            /*
            if (imminentHighImpactEvents.length > 0) {
            */
            if (false) {
            // ----------------------------
               const affectedCurrencies = new Set(imminentHighImpactEvents.map((e: any) => e.currency));
               console.log(`[Macro Breaker] Imminent High-Impact events detected for: ${Array.from(affectedCurrencies).join(", ")}. Force-expiring soft pending orders.`);
               sendEvent({ type: 'progress', message: `[Macro Breaker] Imminent High-Impact events detected for ${Array.from(affectedCurrencies).join(", ")}. Force-canceling pending limit orders.` });
               
               for (const currency of affectedCurrencies) {
                  // Find all PENDING user_trades where symbol includes this currency
                  const { data: pendingTrades } = await supabase.from("user_trades")
                    .select("id, symbol")
                    .eq("status", "PENDING")
                    .like("symbol", `%${currency}%`);
                    
                  if (pendingTrades && (pendingTrades as any[]).length > 0) {
                    const tradeIds = (pendingTrades as any[]).map((t: any) => t.id);
                    await supabase.from("user_trades").update({ 
                      status: "REJECTED", 
                      error_message: "Macro Event Breaker: High-Impact news within 30 minutes." 
                    }).in("id", tradeIds);
                    console.log(`[Macro Breaker] Canceled ${tradeIds.length} pending orders for ${currency} pairs.`);
                  }
               }
            }
          }
        }

        // ==========================================
        // FOMC / CENTRAL BANK INTELLIGENCE
        // Detect both pre-event (imminent) and post-event
        // windows. Sets a system_settings flag so agent-trade
        // can apply the 1.5x size multiplier at execution time.
        // ==========================================
        let fomcModeActive = false;
        let fomcPreEventActive = false;
        if (allEvents) {
          // Post-event: fired within last 6 hours
          const cbStatus = detectCentralBankEvent(allEvents, 6);
          if (cbStatus.isActive) {
            fomcModeActive = true;
            const names = cbStatus.events.map((e: any) => e.title).join(", ");
            console.log(`[FOMC Mode] Post-event window active: ${names}`);
            sendEvent({ type: 'progress', message: `[POST-EVENT VOLATILITY MODE] Central bank event within 6H: ${names}. FOMC size multiplier (1.5x) ACTIVE.` });
          }
          // Pre-event: firing within next 90 minutes
          const upcoming = detectUpcomingFedEvent(allEvents, 90);
          if (upcoming.isPending && upcoming.event) {
            fomcPreEventActive = true;
            fomcModeActive = true;
            console.log(`[FOMC Pre-Event] ${upcoming.event.title} firing in ${upcoming.minutesUntil} minutes. Pre-positioning mode active.`);
            sendEvent({ type: 'progress', message: `[PRE-EVENT MODE] ${upcoming.event.title} fires in ${upcoming.minutesUntil} min. AI confidence boosted for macro-aligned setups. Size multiplier (1.5x) ACTIVE.` });
          }
          // Persist the FOMC window flag to system_settings so agent-trade can read it
          const { error: persistError } = await supabase.from("system_settings").upsert(
            { key: "fomc_window_active", value: String(fomcModeActive) },
            { onConflict: "key" }
          );
          if (persistError) console.warn("[FOMC] Failed to persist fomc_window_active:", persistError.message);
        }

        // ==========================================
        // PHASE 1: ACTIVE SIGNAL VALIDATION SWEEP
        // ==========================================
        console.log(`[Phase 1] Sweeping active APPROVED signals for revalidation...`);
        sendEvent({ type: 'progress', message: `[Phase 1] Validating active signals against live market conditions...` });
        
        let metaApiFailedAlertSent = false;
        const sendMetaApiAlert = async () => {
          if (metaApiFailedAlertSent) return;
          metaApiFailedAlertSent = true;
          const botToken = Deno.env.get("TELEGRAM_BOT_TOKEN");
          const chatId = Deno.env.get("TELEGRAM_CHAT_ID");
          if (botToken && chatId) {
            await fetchWithTimeout(`https://api.telegram.org/bot${botToken}/sendMessage`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ chat_id: chatId, text: `🚨 *CRITICAL DATA FAILURE*\n\nMetaAPI broker feed failed to authenticate or connect.\n\nSignal generation for Forex/Crypto has been aborted to prevent execution misalignment. Please check your broker token.` })
            }).catch(e => console.error("Failed to send telegram alert:", e));
          }
        };
        
        const { data: activeSignals } = await supabase
          .from("trade_opportunities")
          .select("*")
          .eq("status", "APPROVED")
          .neq("timeframe", "1d");

        if (activeSignals && activeSignals.length > 0) {
          for (const signal of activeSignals) {
            try {
              // 1. Math Validation (20-Period Anticipation Horizon TTL: 10 Hours for 30m)
              const hoursElapsed = (Date.now() - new Date(signal.created_at).getTime()) / (1000 * 60 * 60);
              // Minimum 15-minute seasoning guard: Never revalidate signals created < 15 mins ago
              if (hoursElapsed < 0.25) {
                console.log(`[Validation] SKIPPED ${signal.symbol}: Signal created recently (${(hoursElapsed * 60).toFixed(1)}m ago). Allowing minimum 15m seasoning.`);
                continue;
              }

              if (hoursElapsed > 10) {
                await supabase.from("trade_opportunities").update({ status: "EXPIRED", ai_risks: "Expired: 20-period anticipation horizon (10h) reached without fill/continuation." }).eq("id", signal.id);
                // await cancelBrokerOrdersForOpportunity(supabase, signal.id);
                console.log(`[Validation] EXPIRED ${signal.symbol}: 20-period anticipation horizon (10h) reached.`);
                continue;
              }

              // 2. Fetch Live Snapshot
              const result = await fetchPaperBars(signal.symbol, signal.timeframe, 300, supabase);
              const snapshot = getContextSnapshot(
                result.map((b: any) => b.t),
                result.map((b: any) => b.o),
                result.map((b: any) => b.h),
                result.map((b: any) => b.l),
                result.map((b: any) => b.c),
                result.map((b: any) => b.v),
                signal.symbol
              );

              // 3. Math Validation (Bar-Close Stop Loss & Take Profit Hit)
              const currentClose = result.length > 0 ? result[result.length - 1].c : snapshot.current_price;
              const currentHigh = result.length > 0 ? result[result.length - 1].h : snapshot.current_price;
              const currentLow = result.length > 0 ? result[result.length - 1].l : snapshot.current_price;
              const stopLoss = signal.stop_plan_json?.stop;
              const takeProfit = signal.take_profit_json?.tp;
              const atr = snapshot.atr_14 || Math.abs(currentClose * 0.005);
              const catastrophicSlLong = stopLoss ? stopLoss - (atr * 2.0) : null;
              const catastrophicSlShort = stopLoss ? stopLoss + (atr * 2.0) : null;

              const isLimit = (signal.entry_plan_json?.order_type || "").toUpperCase().includes("LIMIT");
              const entryPrice = Number(signal.entry_plan_json?.price || signal.entry_plan_json?.suggested_entry_price || signal.entry_plan_json?.limit_price || 0);
              const isUnfilledLimit = isLimit && entryPrice > 0 && (
                (signal.side === 'LONG' && currentClose > entryPrice) ||
                (signal.side === 'SHORT' && currentClose < entryPrice)
              );

              if (stopLoss) {
                // Trading Central Bar-Close Stop Loss Rule:
                // Evaluated strictly on confirmed bar close, allowing intra-bar wicks to breathe unless catastrophic emergency stop is reached
                const isBarCloseLostLong = signal.side === 'LONG' && (currentClose <= stopLoss || (catastrophicSlLong !== null && currentLow <= catastrophicSlLong));
                const isBarCloseLostShort = signal.side === 'SHORT' && (currentClose >= stopLoss || (catastrophicSlShort !== null && currentHigh >= catastrophicSlShort));

                if (isBarCloseLostLong || isBarCloseLostShort) {
                  await supabase.from("trade_opportunities").update({ 
                    status: "LOST", 
                    r_multiple: -1, 
                    ai_risks: "Technical Invalidation: Confirmed bar close beyond Stop Loss / Pivot level." 
                  }).eq("id", signal.id);
                  console.log(`[Validation] LOST ${signal.symbol}: Confirmed bar close beyond stop loss.`);
                  continue;
                }
              }

              if (takeProfit && !isUnfilledLimit) {
                if ((signal.side === 'LONG' && currentHigh >= takeProfit) || 
                    (signal.side === 'SHORT' && currentLow <= takeProfit)) {
                  let rMult = 2.0; // fallback
                  if (entryPrice && stopLoss) {
                    const risk = Math.abs(entryPrice - stopLoss);
                    if (risk > 0) rMult = Math.abs(takeProfit - entryPrice) / risk;
                  }
                  await supabase.from("trade_opportunities").update({ status: "WON", r_multiple: Number(rMult.toFixed(2)), ai_risks: "Technical Validation: Take Profit hit!" }).eq("id", signal.id);
                  console.log(`[Validation] WON ${signal.symbol}: Take Profit crossed by live price. (+${rMult.toFixed(2)}R)`);
                  continue;
                }
              }

              // 4. Fundamental / AI Revalidation
              let currentContext = newsContext;
              if (!currentContext) {
                const headlines = await fetchRealtimeNews(signal.symbol);
                currentContext = generateMacroContext(signal.symbol, allEvents, headlines);
              }
              
              const evalResult = await revalidateOpportunity(signal, snapshot, currentContext);
              
              if (evalResult.action === "REJECT") {
                await supabase.from("trade_opportunities").update({ status: "REJECTED", ai_risks: `Invalidated by AI Risk Officer: ${evalResult.reason}` }).eq("id", signal.id);
                // await cancelBrokerOrdersForOpportunity(supabase, signal.id);
                console.log(`[Validation] REJECTED ${signal.symbol} by AI: ${evalResult.reason}`);
              } else if (evalResult.action === "TAKE_PROFIT") {
                if (isUnfilledLimit) {
                  console.log(`[Validation] MAINTAIN ${signal.symbol}: Unfilled limit order cannot take profit; maintaining.`);
                  continue;
                }
                let rMult = 1.5;
                if (entryPrice && stopLoss) {
                  const risk = Math.abs(entryPrice - stopLoss);
                  if (risk > 0) rMult = Math.abs(currentClose - entryPrice) / risk;
                }
                await supabase.from("trade_opportunities").update({
                  status: "WON",
                  r_multiple: Number(rMult.toFixed(2)),
                  ai_risks: `Profit Secured by AI Risk Officer: ${evalResult.reason}`
                }).eq("id", signal.id);
                console.log(`[Validation] TAKE_PROFIT (WON) ${signal.symbol} by AI: ${evalResult.reason}`);
                try {
                  const functionsUrl = (Deno.env.get("SUPABASE_URL") || "").replace(/\/$/, "") + "/functions/v1";
                  const ejectHeaders = internalAgentHeaders({ caller: "agent-day AUTO_EJECT" });
                  if (ejectHeaders) {
                    const ejectRes = await fetchWithTimeout(`${functionsUrl}/agent-trade`, {
                      method: "POST",
                      headers: ejectHeaders,
                      body: JSON.stringify({ action: "AUTO_EJECT", opportunity_id: signal.id })
                    }, 60_000);
                    if (!ejectRes.ok) console.error(`[Validation] AUTO_EJECT for ${signal.symbol} returned HTTP ${ejectRes.status}`);
                  }
                } catch (e: any) {
                  console.error(`[Validation] Failed to trigger AUTO_EJECT for ${signal.symbol}:`, e.message);
                }
              } else {
                console.log(`[Validation] MAINTAIN ${signal.symbol}: Thesis remains intact.`);
              }
            } catch (err: any) {
               console.error(`[Validation Error] Failed to revalidate ${signal.symbol}:`, err.message);
               if (err.message === "META_API_FAILURE") {
                 await sendMetaApiAlert();
               }
            }
          }
        }
        // ==========================================
        // PHASE 1B: RUNNER HANDOFF (SCALP -> SWING)
        // ==========================================
        console.log(`[Phase 1B] Scanning active scalps for +2.0R Runner Handoff...`);
        const { data: openScalps } = await supabase
          .from("user_trades")
          .select("*, trade_opportunities!inner(*)")
          .eq("status", "OPEN")
          .eq("trade_opportunities.source", "agent-day");

        if (openScalps && openScalps.length > 0) {
           for (const trade of openScalps) {
              const opp = trade.trade_opportunities;
              const entryPrice = opp?.entry_plan_json?.price || opp?.entry_plan_json?.entry_price || opp?.entry_plan_json?.limit_price;
              const stopLoss = opp?.stop_plan_json?.stop;
              
              if (entryPrice && stopLoss) {
                 const riskDistance = Math.abs(entryPrice - stopLoss);
                 if (riskDistance > 0) {
                    try {
                        const result = await fetchPaperBars(trade.symbol, opp.timeframe || "5Min", 10, supabase);
                        if (result && result.length > 0) {
                           const currentPrice = result[result.length - 1].c;
                           let rMultiple = 0;
                           if (trade.side === "LONG") rMultiple = (currentPrice - entryPrice) / riskDistance;
                           else rMultiple = (entryPrice - currentPrice) / riskDistance;
    
                           if (rMultiple >= 2.0) {
                              console.log(`[Runner Handoff] ${trade.symbol} hit +${rMultiple.toFixed(2)}R! Handing off to Execution Desk...`);
                              sendEvent({ type: 'progress', message: `[Runner Handoff] Scalp on ${trade.symbol} reached +2.0R. Sending to Execution Desk for Break-Even adjustment.` });
                              
                              const webhookUrl = (Deno.env.get("SUPABASE_URL") || "").replace(/\/$/, "") + "/functions/v1/agent-trade";
                              const handoffHeaders = internalAgentHeaders({ caller: "agent-day RUNNER_HANDOFF" });
                              if (handoffHeaders) {
                                await fetchWithTimeout(webhookUrl, {
                                   method: "POST",
                                   headers: handoffHeaders,
                                   body: JSON.stringify({ action: "RUNNER_HANDOFF", trade_id: trade.id })
                                }, 60_000).catch(e => console.error("Failed to ping agent-trade:", e));
                              }
                           }
                        }
                    } catch (e: any) {
                        console.error("[Runner Handoff] Failed to check price for", trade.symbol, e?.message);
                    }
                 }
              }
           }
        }

        const chunkSize = 10;
        for (let i = 0; i < symbols.length; i += chunkSize) {
          const chunk = symbols.slice(i, i + chunkSize);
          await Promise.all(chunk.map(async (symbol: string) => {
          try {
            if (!isManual && !isMarketOpen(symbol)) {
              console.log(`[Market Hours] Skipping ${symbol}: Market is closed.`);
              sendEvent({ type: 'progress', message: `[Market Hours] Skipping ${symbol}: Market is closed.` });
              return;
            }

            // --- ACTIVE POSITION EXPOSURE & STACKING GUARD (Preventing Code:10019 Margin Exhaustion) ---
            if (!isManual) {
              const { data: activeTrades } = await supabase
                .from("user_trades")
                .select("id, status, trade_type")
                .eq("symbol", symbol)
                .in("status", ["OPEN", "PENDING", "VPS_PENDING", "VPS_PROCESSING"]);

              if (activeTrades && activeTrades.length > 0) {
                console.log(`[Exposure Guard] Skipping ${symbol}: Active position already open (${activeTrades.length} legs).`);
                sendEvent({ type: 'progress', message: `[Exposure Guard] Skipping ${symbol}: Active position already open.` });
                return;
              }
            }

            // --- PRE-AI CORRELATED ASSET EXPOSURE & HIVE-MIND ALIGNMENT ---
            const correlationGroups: string[][] = [
              ["XAUUSD", "XAGUSD"],
              ["US30", "NAS100", "SPX500", "GER30", "JP225"],
              ["EURUSD", "GBPUSD"],
              ["UKOIL", "USOIL"],
              ["AAPL", "TSLA", "NVDA", "AMZN", "MSFT", "META", "GOOGL"],
            ];
            const group = correlationGroups.find(g => g.includes(symbol));
            let openCorrelatedTrades: { side: string; symbol: string }[] = [];
            if (group && !isManual) {
              const peers = group.filter(s => s !== symbol);
              const { data: peerTrades } = await supabase
                .from("user_trades")
                .select("side, symbol")
                .in("symbol", peers)
                .in("status", ["OPEN", "PENDING", "VPS_PENDING", "VPS_PROCESSING"]);
              if (peerTrades && peerTrades.length > 0) {
                openCorrelatedTrades = peerTrades;
                // Pre-AI Correlated Asset Exposure Gate (Index / Commodity Stacking Shield)
                const openSyms = peerTrades.map((t: any) => `${t.symbol} (${t.side})`).join(", ");
                const rejectReason = `Skipped: Correlated Asset Shield Active. Active position(s) open in correlated peer: ${openSyms}. Pre-AI gate blocked correlated risk stacking.`;
                console.log(`[${symbol}] [Correlation Shield] ${rejectReason}`);
                sendEvent({ type: 'progress', message: `[${symbol}] ${rejectReason}` });
                rejections.push({ symbol, reason: rejectReason, layer: "Correlation Shield" });
                return;
              }
            }

            // --- HIVE-MIND MACRO SWING DIRECTIVE ---
            let macroSwingDirective: string | null = null;
            try {
              const { data: activeSwings } = await supabase
                .from("trade_opportunities")
                .select("side, symbol, ai_summary, confidence")
                .in("symbol", group || [symbol])
                .eq("timeframe", "1d")
                .in("status", ["ACTIVE", "APPROVED", "PUBLISHED", "PENDING_APPROVAL"])
                .order("created_at", { ascending: false })
                .limit(1);

              if (activeSwings && activeSwings.length > 0) {
                const swing = activeSwings[0];
                macroSwingDirective = `[HIVE-MIND 1D MACRO DIRECTIVE] The 1D Swing Desk has an active ${swing.side} thesis on ${swing.symbol} (Confidence: ${swing.confidence}%). Intraday (30m) analysis MUST prioritize ${swing.side} setups or require exceptional counter-trend S/R divergence confirmation.`;
                console.log(`[Hive Mind] ${symbol} aligned with 1D macro ${swing.side} directive from ${swing.symbol}.`);
                sendEvent({ type: 'progress', message: `[Hive Mind] Aligned with 1D ${swing.side} thesis from ${swing.symbol}.` });
              }
            } catch (e: any) {
              console.warn(`[Hive Mind] Failed to fetch 1D swing context: ${e.message}`);
            }

            // --- SESSION-AWARE LIQUIDITY GATE FOR EQUITY INDICES ---
            const equityIndices = ["US30", "NAS100", "SPX500", "GER30"];
            if (!isManual && equityIndices.includes(symbol)) {
              const currentUtcHour = new Date().getUTCHours();
              // Indices experience low volume and spread widening during Asian session (22:00 to 06:00 UTC)
              if (currentUtcHour >= 22 || currentUtcHour < 6) {
                console.log(`[Session Gate] Skipping ${symbol}: Outside active index liquidity hours (06:00-22:00 UTC, current: ${currentUtcHour}:00 UTC).`);
                sendEvent({ type: 'progress', message: `[Session Gate] Skipping ${symbol}: Off-hours low liquidity.` });
                return;
              }
            }
            await insertAuditLog(supabase, {
              actor_type: "SYSTEM",
              action: "RESEARCH_RUN",
              entity_type: "research",
              payload_json: { symbol, timeframe, agent: "agent-day", model_id: modelId, model_version: modelVersion },
            });

            // --- LAYER 0: MACRO BLACKOUT WINDOW ---
            if (["XAUUSD", "XAGUSD", "BTCUSD"].includes(symbol) && allEvents) {
              const nowMs = Date.now();
              const thirtyMins = 30 * 60 * 1000;
              const blackoutEvents = allEvents.filter((e: any) => {
                 if (e.impact !== "High" || e.country !== "USD") return false;
                 const eventTime = new Date(e.date).getTime();
                 const timeDiff = Math.abs(eventTime - nowMs);
                 return timeDiff <= thirtyMins;
              });

              if (blackoutEvents.length > 0) {
                 const evNames = blackoutEvents.map((e: any) => e.title).join(", ");
                 console.log(`[Layer 0] Macro Blackout Window Active: Halting ${symbol} due to ${evNames}`);
                 sendEvent({ type: 'progress', message: `[Layer 0] Macro Blackout Window Active: Halting ${symbol} due to High-Impact USD event within ±30m.` });
                 rejections.push({
                   symbol,
                   reason: `Macro Blackout Window: Halting origination due to High-Impact USD event within ±30m (${evNames})`,
                   layer: "Layer 0"
                 });
                 return; // Halt this execution completely for this symbol
              }
            }

            let bars: Bar[];
            let source: string;
            try {
              console.log(`[Data Fetch] Fetching market data for ${symbol}...`);
              sendEvent({ type: 'progress', message: `[Data Fetch] Fetching historical price data for ${symbol}...` });
              const result = await fetchPaperBars(symbol, timeframe, 300, supabase);
              bars = result;
              source = "Broker API";
            } catch (err: any) {
              console.error(`[Data Fetch Error] Failed to fetch data for ${symbol}: ${err.message}`);
              if (err.message === "META_API_FAILURE") {
                await sendMetaApiAlert();
              }
              await insertAuditLog(supabase, {
                actor_type: "SYSTEM",
                action: "API_TIMEOUT",
                entity_type: "research",
                payload_json: { symbol, reason: "Market data fetch failed", error: err.message },
              });
              rejections.push({
                symbol,
                reason: `Data Fetch Error: ${err.message}`,
                layer: "Data"
              });
              return;
            }
            
            console.log(`\n[Info] [Data Fetch v2] Successfully fetched ${bars.length} bars from ${source} for ${symbol}.`);
            sendEvent({ type: 'progress', message: `[Data Fetch v2] Successfully acquired ${bars.length} data points from ${source}.` });

            // Store fetched bars in PTI database asynchronously
            // [TEMPORARILY DISABLED] This is causing WORKER_RESOURCE_LIMIT due to thousands of unawaited N+1 queries.
            // saveBars(supabase, symbol, timeframe, bars).catch(err => 
            //   console.error(`[Error] Failed to save bars for ${symbol}:`, err)
            // );

            if (bars.length < 50) {
              rejections.push({ symbol, reason: `Insufficient historical data (${bars.length} bars)`, layer: "Data" });
              sendEvent({ type: 'progress', message: `[Rejected] Insufficient data for ${symbol}.` });
              return;
            }

            // LAYER A: Deterministic Evaluation Guard
            sendEvent({ type: 'progress', message: `[Layer A: Deterministic Guard] Evaluating mathematical momentum and regime...` });
            
            // Fetch 1D Macro Trend & HTF Support/Resistance
            let htf_trend: 'BULLISH' | 'BEARISH' | 'CHOP' = 'CHOP';
            let htf_support: number[] = [];
            let htf_resistance: number[] = [];
            let htf_pivot: number | null = null;
            
            let mtfa_trend: 'BULLISH' | 'BEARISH' | 'CHOP' | undefined;
            let mtfa_ema_50: number | null = null;
            let mtfa_ema_200: number | null = null;

            if (timeframe !== '1D') {
              try {
                const result = await fetchPaperBars(symbol, '1D', 300, supabase);
                const dailySnapshot = getContextSnapshot(
                  result.map((b: any) => b.t),
                  result.map((b: any) => b.o),
                  result.map((b: any) => b.h),
                  result.map((b: any) => b.l),
                  result.map((b: any) => b.c),
                  result.map((b: any) => b.v),
                  symbol
                );
                if (dailySnapshot.trend_alignment.startsWith('BULLISH')) htf_trend = 'BULLISH';
                else if (dailySnapshot.trend_alignment.startsWith('BEARISH')) htf_trend = 'BEARISH';
                
                if (result.length > 0) {
                  const lastBar = result[result.length - 1];
                  const pivots = calculatePivotPoints(lastBar.h, lastBar.l, lastBar.c);
                  htf_support = pivots.support;
                  htf_resistance = pivots.resistance;
                  htf_pivot = pivots.pivot;
                }
                
                // Fetch MTFA (1H or 4H) for confluence
                const mtfaTf = timeframe === '15Min' ? '1H' : '4H';
                const mtfaResult = await fetchPaperBars(symbol, mtfaTf, 300, supabase);
                const mtfaSnapshot = getContextSnapshot(
                  mtfaResult.map((b: any) => b.t),
                  mtfaResult.map((b: any) => b.o),
                  mtfaResult.map((b: any) => b.h),
                  mtfaResult.map((b: any) => b.l),
                  mtfaResult.map((b: any) => b.c),
                  mtfaResult.map((b: any) => b.v),
                  symbol
                );
                if (mtfaSnapshot.trend_alignment.startsWith('BULLISH')) mtfa_trend = 'BULLISH';
                else if (mtfaSnapshot.trend_alignment.startsWith('BEARISH')) mtfa_trend = 'BEARISH';
                else mtfa_trend = 'CHOP';
                
                mtfa_ema_50 = mtfaSnapshot.ema_50;
                mtfa_ema_200 = mtfaSnapshot.ema_200;
              } catch (e) {
                console.warn(`[Macro Fetch] Failed to fetch 1D/MTFA trend for ${symbol}`);
              }
            }

            const rawSnapshot = getContextSnapshot(
              bars.map((b) => b.t),
              bars.map((b) => b.o),
              bars.map((b) => b.h),
              bars.map((b) => b.l),
              bars.map((b) => b.c),
              bars.map((b) => b.v),
              symbol
            );
            if (htf_pivot) rawSnapshot.htf_pivot = htf_pivot;
            rawSnapshot.htf_trend = htf_trend;
            rawSnapshot.mtfa_trend = mtfa_trend;
            rawSnapshot.mtfa_ema_50 = mtfa_ema_50;
            rawSnapshot.mtfa_ema_200 = mtfa_ema_200;
            if (htf_support.length > 0) {
              rawSnapshot.htf_support = htf_support;
              rawSnapshot.htf_resistance = htf_resistance;
            }
            
            // Inject macro context if provided via URL params
            let fundamental_context = newsContext;
            if (!fundamental_context) {
              const headlines = await fetchRealtimeNews(symbol);
              fundamental_context = generateMacroContext(symbol, allEvents, headlines);
              // FOMC context injection
              if (fomcModeActive) {
                const fomcTag = fomcPreEventActive ? `[FOMC_PRE_EVENT: Firing soon — high volatility expected]` : `[FOMC_JUST_FIRED: Post-event volatility window active]`;
                fundamental_context = fomcTag + "\n" + fundamental_context;
              }
              // Macro confidence boost
              const headlines2 = headlines || [];
              const macroBoost = computeMacroConfidenceBoost(symbol, "LONG", allEvents, headlines2);
              if (macroBoost > 0 && fomcModeActive) {
                fundamental_context += `\n[FOMC MACRO BOOST: +8 confidence authorized for macro-aligned setup]`;
              }
              if (symbol === "XAGUSD" || symbol === "XAUUSD") {
                const correlatedPeer = symbol === "XAGUSD" ? "XAUUSD" : "XAGUSD";
                try {
                  const { data: peerNews } = await supabase
                    .from("market_context")
                    .select("macro_bias, narrative")
                    .eq("symbol", correlatedPeer)
                    .eq("agent_persona", "MACRO_SCOUT")
                    .gt("expires_at", new Date().toISOString())
                    .order("created_at", { ascending: false })
                    .limit(1)
                    .maybeSingle();

                  if (peerNews) {
                    const peerSide = peerNews.macro_bias === "BULLISH" ? "LONG" : "SHORT";
                    fundamental_context += `\n\n[PRECIOUS METALS INTER-ASSET CORRELATION]\nA live Tier-1 macro catalyst has fired for benchmark ${correlatedPeer} (${peerSide}). Details: ${peerNews.narrative}. Due to 90% precious metals correlation, ${symbol} SHOULD CONSIDER this fundamental macro direction.`;
                    sendEvent({ type: 'progress', message: `[${symbol}] Inherited macro sentiment (${peerSide}) from correlated peer ${correlatedPeer}.` });
                  }
                } catch (e) {}
              } else if (symbol === "UKOIL" || symbol === "USOIL") {
                const correlatedPeer = symbol === "UKOIL" ? "USOIL" : "UKOIL";
                try {
                  const { data: peerNews } = await supabase
                    .from("market_context")
                    .select("macro_bias, narrative")
                    .eq("symbol", correlatedPeer)
                    .eq("agent_persona", "MACRO_SCOUT")
                    .gt("expires_at", new Date().toISOString())
                    .order("created_at", { ascending: false })
                    .limit(1)
                    .maybeSingle();

                  if (peerNews) {
                    const peerSide = peerNews.macro_bias === "BULLISH" ? "LONG" : "SHORT";
                    fundamental_context += `\n\n[CRUDE OIL ENERGY INTER-ASSET CORRELATION]\nA live Tier-1 macro catalyst has fired for benchmark ${correlatedPeer} (${peerSide}). Details: ${peerNews.narrative}. Due to >95% crude oil correlation (Brent/WTI), ${symbol} SHOULD CONSIDER this fundamental macro direction.`;
                    sendEvent({ type: 'progress', message: `[${symbol}] Inherited macro sentiment (${peerSide}) from correlated peer ${correlatedPeer}.` });
                  }
                } catch (e) {}
              }
            }

            if (macroSwingDirective) {
              fundamental_context += `\n\n${macroSwingDirective}`;
            }

            // ETF flow sentiment for crypto assets
            let etf_flow_context: string | undefined;
            if (symbol.includes("BTC") || symbol.includes("ETH")) {
              try {
                const etfFlow = await fetchETFFlowSentiment(symbol);
                if (etfFlow.signal !== "NEUTRAL") {
                  etf_flow_context = `[ETF FLOW INTELLIGENCE]\n${etfFlow.summary}\nDirective: ${etfFlow.signal === "BULLISH" ? "Institutional demand floor detected. Favour LONG setups with strong technical confluence." : "Distribution signal detected. Favour SHORT setups or tighter risk management on LONG."}\n`;
                  sendEvent({ type: 'progress', message: `[ETF Flow] ${symbol}: ${etfFlow.summary}` });
                }
              } catch (etfErr: any) {
                console.warn(`[ETF Flow] ${symbol}: ${etfErr.message}`);
              }
            }

            // Fetch swing/positional agent context from market_context table
            let agent_context: any[] = [];
            try {
              const { data: ctxRows } = await supabase
                .from('market_context')
                .select('agent_persona, macro_bias, key_levels, invalidation_price, narrative')
                .eq('symbol', symbol)
                .gt('expires_at', new Date().toISOString())
                .order('created_at', { ascending: false })
                .limit(5);
              if (ctxRows && ctxRows.length > 0) {
                agent_context = ctxRows;
                console.log(`[Market Context] Loaded ${ctxRows.length} agent context entries for ${symbol}`);
                sendEvent({ type: 'progress', message: `[Market Context] Swing Trader Fib levels loaded for ${symbol}: ${ctxRows.map((c: any) => c.agent_persona + ' → ' + c.macro_bias).join(', ')}` });
              }
            } catch (ctxErr: any) {
              console.warn(`[Market Context] Failed to load agent context for ${symbol}: ${ctxErr.message}`);
            }

            const snapshot = {
              ...rawSnapshot,
              fundamental_context: etf_flow_context ? (fundamental_context + "\n" + etf_flow_context) : fundamental_context,
              agent_context: agent_context.length > 0 ? agent_context : undefined,
              liquidity_sweep_directive: computeLiquiditySweepScore(rawSnapshot, (rawSnapshot as any).mtfa_trend).directive || undefined,
            };

            // PRE-EVALUATION ASSET ISOLATION (with candle-duration caching)
            // Check if this symbol was already isolated on this cron cycle's candle
            const tfMinutes: Record<string, number> = { '30M': 30, '1H': 60, '4H': 240, '1D': 1440 };
            const candleDurationMs = (tfMinutes[timeframe.toUpperCase()] || 240) * 60 * 1000;
            const { data: recentIsolation } = await supabase
              .from('audit_log')
              .select('created_at')
              .eq('action', 'REJECTED_BY_RISK_PRE_AI')
              .eq('entity_type', 'research')
              .filter('payload_json->>symbol', 'eq', symbol)
              .gte('created_at', new Date(Date.now() - candleDurationMs).toISOString())
              .limit(1);

            if (recentIsolation && recentIsolation.length > 0 && !isManual) {
              console.log(`[Pre-AI Guard] Cached skip for ${symbol}: Already isolated within this ${timeframe} candle.`);
              sendEvent({ type: 'progress', message: `[Pre-AI Guard] Cached skip for ${symbol}: Isolated this candle.` });
              rejections.push({ symbol, reason: 'Cached isolation skip (already checked this candle)', layer: 'Pre-AI Guard' });
              return;
            }

            // --- PRE-AI WEEKEND CRYPTO INTRADAY LIQUIDITY GATE ---
            // Intraday 30m crypto trading on weekends suffers from fiat settlement closures (Fedwire/CHIPS/SEPA),
            // evaporated book depth (60-80%), widened broker spreads, and high retail fakeout rates.
            if (!isManual && isCrypto(symbol)) {
              const now = new Date();
              const day = now.getUTCDay(); // 0 = Sun, 5 = Fri, 6 = Sat
              const hour = now.getUTCHours();
              const isWeekendWindow = (day === 5 && hour >= 21) || (day === 6) || (day === 0 && hour < 18);
              if (isWeekendWindow) {
                const rejectReason = `Skipped: Weekend Crypto Liquidity Gate (Friday 21:00 UTC to Sunday 18:00 UTC). Intraday 30m crypto setups are blocked on weekends due to low liquidity, retail chop, and widened market-maker spreads.`;
                console.log(`[${symbol}] [Weekend Crypto Gate] ${rejectReason}`);
                sendEvent({ type: 'progress', message: `[${symbol}] Weekend crypto liquidity drought. Skipped LLM.` });
                await insertAuditLog(supabase, {
                  actor_type: "SYSTEM",
                  action: "REJECTED_BY_WEEKEND_CRYPTO_GATE",
                  entity_type: "research",
                  payload_json: { symbol, reason: rejectReason },
                });
                rejections.push({ symbol, reason: rejectReason, layer: "Weekend Crypto Gate" });
                return;
              }
            }

            // --- LATE-SESSION INTRADAY LIQUIDITY & ROLLOVER PROXIMITY CUTOFF ---
            // Intraday 30m positions entered after 18:30 UTC face widening spreads and dropping market depth ahead of 21:00 UTC rollover.
            // 24/7 Crypto (BTCUSD, ETHUSD) and US Equities during market open are exempt.
            if (!isManual && !isCrypto(symbol) && !isUsEquity(symbol)) {
              const now = new Date();
              const utcHours = now.getUTCHours();
              const utcMinutes = now.getUTCMinutes();
              const totalUtcMins = utcHours * 60 + utcMinutes;
              // 18:30 UTC (1110 mins) to 22:00 UTC (1320 mins)
              if (totalUtcMins >= 1110 && totalUtcMins <= 1320) {
                const rejectReason = `Skipped: Late-Session Liquidity Cutoff (18:30-22:00 UTC). Interbank depth-of-book thins ahead of daily settlement rollover. Intraday 30m entries halted to protect expectancy.`;
                console.log(`[${symbol}] [Session Cutoff] ${rejectReason}`);
                sendEvent({ type: 'progress', message: `[${symbol}] ${rejectReason}` });
                rejections.push({ symbol, reason: rejectReason, layer: "Session Cutoff" });
                return;
              }
            }

            // --- PRE-AI ASIAN SESSION LOW-LIQUIDITY CUTOFF FOR NON-ASIAN FX ---
            // European and US pairs (EURUSD, GBPUSD, USDCAD, USDCHF, etc.) have low liquidity and wide spreads during Asian hours (22:00-06:00 UTC).
            // Bypassing them pre-AI eliminates ~80% of unnecessary LLM evaluations and prevents Asian chop traps.
            // Asian/Pacific pairs (USDJPY, GBPJPY, EURJPY, AUDUSD, NZDUSD, JP225) and 24/7 Crypto remain active.
            if (!isManual && !isAsianOrPacificAsset(symbol)) {
              const now = new Date();
              const utcHours = now.getUTCHours();
              if (utcHours >= 22 || utcHours < 6) {
                const rejectReason = `Skipped: Asian Session Kill Zone (${utcHours}:00 UTC). Non-Asian FX pairs lack institutional liquidity during Tokyo hours. Pre-AI filter skipped LLM evaluation.`;
                console.log(`[${symbol}] [Asian Session Gate] ${rejectReason}`);
                sendEvent({ type: 'progress', message: `[${symbol}] Asian session low-liquidity window. Skipped LLM.` });
                await insertAuditLog(supabase, {
                  actor_type: "SYSTEM",
                  action: "REJECTED_BY_SESSION_GATE",
                  entity_type: "research",
                  payload_json: { symbol, reason: rejectReason },
                });
                rejections.push({ symbol, reason: rejectReason, layer: "Session Gate" });
                return;
              }
            }

            // --- COMMODITY DAILY ROLLOVER BLACKOUT GUARD ---
            if (["UKOIL", "USOIL"].includes(symbol)) {
              const now = new Date();
              const utcHours = now.getUTCHours();
              const utcMinutes = now.getUTCMinutes();
              const totalUtcMins = utcHours * 60 + utcMinutes;
              // 21:00 UTC (1260 mins) to 22:15 UTC (1335 mins)
              if (totalUtcMins >= 1260 && totalUtcMins <= 1335) {
                const rejectReason = `Skipped: Commodity daily rollover maintenance window (21:00-22:15 UTC). Broker returns Error 10018 (Market Closed).`;
                console.log(`[${symbol}] [Rollover Guard] ${rejectReason}`);
                sendEvent({ type: 'progress', message: `[${symbol}] ${rejectReason}` });
                rejections.push({ symbol, reason: rejectReason, layer: "Session Filter" });
                return;
              }
            }

            sendEvent({ type: 'progress', message: `[Pre-AI Guard] Validating global signal constraints for ${symbol}...` });
            const candidateSide = (snapshot.trend_alignment?.startsWith('BULLISH') || snapshot.htf_trend === 'BULLISH') ? 'LONG' : ((snapshot.trend_alignment?.startsWith('BEARISH') || snapshot.htf_trend === 'BEARISH') ? 'SHORT' : undefined);
            const riskValidation = await validateGlobalSignal(supabase, symbol, snapshot, isManual, candidateSide);
            if (!riskValidation.valid) {
              console.log(`[Pre-AI Guard] REJECTED ${symbol}: ${riskValidation.reason}`);
              sendEvent({ type: 'progress', message: `[Pre-AI Guard] Skipped ${symbol}: Exposure constraints violated.` });
              await insertAuditLog(supabase, {
                actor_type: "SYSTEM",
                action: "REJECTED_BY_RISK_PRE_AI",
                entity_type: "research",
                payload_json: { symbol, reason: riskValidation.reason },
              });
              
              rejections.push({
                symbol,
                reason: riskValidation.reason,
                layer: "Pre-AI Guard"
              });
              return;
            }

            // --- CENTRAL BANK INTERVENTION & SOVEREIGN YIELD VETO ---
            const cbValidation = await validateCentralBankIntervention(supabase, symbol, (snapshot.trend_alignment?.startsWith('BULLISH') ? 'LONG' : (snapshot.trend_alignment?.startsWith('BEARISH') ? 'SHORT' : 'LONG')));
            if (!cbValidation.valid) {
              console.log(`[Pre-AI Guard] REJECTED ${symbol}: ${cbValidation.reason}`);
              sendEvent({ type: 'progress', message: `[Pre-AI Guard] Skipped ${symbol}: Central Bank Intervention lockout.` });
              await insertAuditLog(supabase, {
                actor_type: "SYSTEM",
                action: "REJECTED_BY_RISK_PRE_AI",
                entity_type: "research",
                payload_json: { symbol, reason: cbValidation.reason },
              });
              rejections.push({ symbol, reason: cbValidation.reason || "Central bank intervention lockout", layer: "Pre-AI Guard" });
              return;
            }

            // --- MANDATORY HTF REGIME ALIGNMENT GATE ---
            // Intraday 30m counter-trend setups must strictly possess verified institutional liquidity displacement.
            // Trading against the 1D/4H macro trend without a liquidity sweep or S/R flip yields negative expectancy.
            const htfTrend = (snapshot.htf_trend || "").toUpperCase();
            if ((htfTrend === "BEARISH" || htfTrend === "BULLISH") && candidateSide && !isManual) {
              const isCounterTrend = (htfTrend === "BEARISH" && candidateSide === "LONG") ||
                                     (htfTrend === "BULLISH" && candidateSide === "SHORT");
              if (isCounterTrend) {
                const hasSweep = snapshot.asian_sweep && snapshot.asian_sweep !== "NONE";
                const hasSweepScore = (snapshot as any).liquidity_sweep_score && (snapshot as any).liquidity_sweep_score >= 80;
                const srFlip = (snapshot as any).sr_flip;
                const hasSRFlip = srFlip && srFlip.type !== "NONE" && srFlip.holding_confirmed;
                if (!hasSweep && !hasSweepScore && !hasSRFlip) {
                  const rejectReason = `Zero-Token Pre-Filter: Mandatory HTF Regime Alignment. 1D/4H macro trend is ${htfTrend}. Proposing counter-trend ${candidateSide} without verified liquidity sweep or confirmed S/R flip is prohibited. LLM skipped.`;
                  console.log(`[${symbol}] [HTF Gate] ${rejectReason}`);
                  sendEvent({ type: 'progress', message: `[${symbol}] Counter-trend to ${htfTrend} without sweep. Skipped LLM.` });
                  await insertAuditLog(supabase, {
                    actor_type: "SYSTEM",
                    action: "REJECTED_BY_HTF_ALIGNMENT_GATE",
                    entity_type: "research",
                    payload_json: { symbol, reason: rejectReason },
                  });
                  rejections.push({ symbol, reason: rejectReason, layer: "HTF Alignment Gate" });
                  return;
                }
              }
            }

            // --- PRE-AI SPREAD-TO-ATR EXPECTANCY & LIVE BROKER SPREAD GUARD (TCA Engine) ---
            if (!isManual) {
              // 1. Check if broker recently failed execution on this symbol with SPREAD_TOO_WIDE within the last 60 minutes
              const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
              const { data: recentSpreadRejection } = await supabase
                .from("user_trades")
                .select("error_message, created_at")
                .eq("symbol", symbol)
                .eq("status", "FAILED")
                .like("error_message", "SPREAD_TOO_WIDE%")
                .gte("created_at", oneHourAgo)
                .order("created_at", { ascending: false })
                .limit(1);

              if (recentSpreadRejection && recentSpreadRejection.length > 0) {
                const spreadErr = recentSpreadRejection[0].error_message;
                const rejectReason = `Pre-AI TCA Guard: Broker recently rejected ${symbol} due to blown-out spread (${spreadErr}) within the last hour. Skipped LLM evaluation to protect transaction expectancy.`;
                console.log(`[${symbol}] [Spread Guard] ${rejectReason}`);
                sendEvent({ type: 'progress', message: `[Spread Guard] ${symbol}: Wide broker spread (${spreadErr}). LLM skipped.` });
                await insertAuditLog(supabase, {
                  actor_type: "SYSTEM",
                  action: "REJECTED_BY_SPREAD_GUARD",
                  entity_type: "research",
                  payload_json: { symbol, reason: rejectReason },
                });
                rejections.push({ symbol, reason: rejectReason, layer: "Pre-AI Spread Guard" });
                return;
              }

              // 2. Structural Spread-to-ATR Ratio check
              // If typical broker spread exceeds 20% of 30m ATR, transaction friction destroys strategy expectancy.
              const typicalBrokerSpreads: Record<string, number> = {
                BTCUSD: 3.50,
                ETHUSD: 0.50,
                XAUUSD: 0.40,
                XAGUSD: 0.03,
                US30: 3.00,
                NAS100: 2.00,
                SPX500: 0.60,
                GER30: 2.00,
                JP225: 15.0,
                EURUSD: 0.00018,
                GBPUSD: 0.00025,
                USDJPY: 0.025,
                USDCAD: 0.00025,
                USDCHF: 0.00025,
                AUDUSD: 0.00022,
                NZDUSD: 0.00025,
                EURJPY: 0.025,
                GBPJPY: 0.035,
              };
              const typicalSpread = typicalBrokerSpreads[symbol] || 0;
              const currentAtr = snapshot.atr_14 || 0;
              if (typicalSpread > 0 && currentAtr > 0) {
                const spreadToAtrRatio = typicalSpread / currentAtr;
                if (spreadToAtrRatio > 0.20) {
                  const rejectReason = `Pre-AI TCA Guard: Structural spread-to-ATR ratio (${(spreadToAtrRatio * 100).toFixed(1)}%) exceeds institutional 20% ceiling (Typical Spread: ${typicalSpread}, 30m ATR: ${currentAtr.toFixed(4)}). Transaction costs exceed statistical expectancy. LLM skipped.`;
                  console.log(`[${symbol}] [Spread-to-ATR Guard] ${rejectReason}`);
                  sendEvent({ type: 'progress', message: `[Spread-to-ATR Guard] ${symbol}: High friction (${(spreadToAtrRatio * 100).toFixed(0)}% of ATR). LLM skipped.` });
                  await insertAuditLog(supabase, {
                    actor_type: "SYSTEM",
                    action: "REJECTED_BY_SPREAD_GUARD",
                    entity_type: "research",
                    payload_json: { symbol, reason: rejectReason },
                  });
                  rejections.push({ symbol, reason: rejectReason, layer: "Pre-AI Spread Guard" });
                  return;
                }
              }
            }

            console.log(`[Strategy Eval] Market snapshot for ${symbol}: Trend=${snapshot.trend_alignment}, RSI=${snapshot.rsi_14?.toFixed(2) ?? 'N/A'}, CurrentPrice=${snapshot.current_price}`);
            
            // LAYER A: Deterministic Guard
            // [MODIFIED]: CHOP regimes now bypass the halt and proceed to the AI for Mean Reversion evaluation.
            if ((snapshot.trend_alignment as string) === 'UNTRADEABLE') {
              // Reserve for future hard mathematical rejects (e.g. extreme volatility halts)
              return;
            }

            // --- AI MEMORY CALIBRATION ---
            console.log(`[Data Fetch] Querying historical ledger for ${symbol}...`);
            sendEvent({ type: 'progress', message: `[AI Memory] Pulling last 5 trades to calibrate bias for ${symbol}...` });
            const { data: pastTrades } = await supabase
              .from("trade_opportunities")
              .select("status, side, ai_summary, ai_risks, r_multiple")
              .eq("symbol", symbol)
              .in("status", ["WON", "LOST", "REJECTED"])
              .order("created_at", { ascending: false })
              .limit(5);

            let historicalMemory = "";
            if (pastTrades && pastTrades.length > 0) {
              historicalMemory = pastTrades.map((t: any, i: number) => {
                let text = `Past Decision ${i+1} (${t.side} -> ${t.status}, ${t.r_multiple !== null ? t.r_multiple + 'R' : 'N/A'}): "${t.ai_summary || 'No rationale logged'}"`;
                if (t.status === 'REJECTED' && t.ai_risks && t.ai_risks.includes('Invalidated')) {
                  text += `\n   -> [CRITICAL] REASON FOR INVALIDATION: "${t.ai_risks}" - You must learn from this and avoid similar structural setups.`;
                }
                return text;
              }).join("\n");
            }

            // === SIGNAL SLEEP MODE ===
            // If this symbol has 2+ consecutive C-Tier / consolidation rejections in the last 2 hours,
            // skip AI evaluation to reduce compute waste and database noise.
            const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
            const { data: recentRejections } = await supabase
              .from('trade_opportunities')
              .select('ai_summary, confidence')
              .eq('symbol', symbol)
              .eq('status', 'REJECTED')
              .gte('created_at', twoHoursAgo)
              .order('created_at', { ascending: false })
              .limit(2);
            
            if (recentRejections && recentRejections.length >= 2) {
              const allCTierOrInflection = recentRejections.every((r: any) => 
                r.ai_summary?.includes('INFLECTION_POINT_WAIT') || 
                r.ai_summary?.includes('C-Tier') || 
                r.ai_summary?.includes('NONE -> NONE') ||
                r.ai_summary?.includes('No valid') ||
                (r.confidence != null && r.confidence <= 50)
              );
              if (allCTierOrInflection) {
                console.log(`[Sleep Mode] ${symbol}: 2 consecutive C-Tier / consolidation rejections. Entering 2-hour sleep mode.`);
                sendEvent({ type: 'progress', message: `[Sleep Mode] ${symbol}: Market is in tight consolidation. Skipping for 2 hours to reduce noise.` });
                rejections.push({ symbol, reason: 'Sleep mode: 2 consecutive C-Tier rejections in 2h window', layer: 'Sleep Mode' });
                return;
              }
            }

            // === ZERO-TOKEN DETERMINISTIC CANDIDATE PRE-FILTER ===
            // Filter out flat/dead chop markets before invoking the LLM to eliminate token waste.
            if (!isManual) {
              const hasTrend = snapshot.trend_alignment && (snapshot.trend_alignment.startsWith("BULLISH") || snapshot.trend_alignment.startsWith("BEARISH"));
              const hasPattern = snapshot.candlestick_pattern && snapshot.candlestick_pattern !== "NONE";
              const hasDivergence = (snapshot.rsi_divergence && snapshot.rsi_divergence !== "NONE") || (snapshot.macd_divergence && snapshot.macd_divergence !== "NONE");
              const hasSRFlip = snapshot.sr_flip && (snapshot.sr_flip as any).type !== "NONE" && (snapshot.sr_flip as any).holding_confirmed;
              const hasAsianSweep = snapshot.asian_sweep && snapshot.asian_sweep !== "NONE";
              const hasUnfilledGap = snapshot.has_unfilled_gap === true;
              const hasSMCZone = Boolean(snapshot.bullish_fvg_50pct || snapshot.bearish_fvg_50pct || snapshot.bullish_ob_50pct || snapshot.bearish_ob_50pct);
              const hasMacroNews = Boolean(snapshot.fundamental_context || (snapshot.agent_context && snapshot.agent_context.length > 0));
              const hasVolumeSurge = Boolean(snapshot.volume_surge || (snapshot.volume_ratio && snapshot.volume_ratio >= 1.3));

              // Check proximity to key pivot/profile levels (within 0.75%)
              const p = snapshot.current_price;
              const isNearPivots = Boolean(
                (snapshot.htf_pivot && Math.abs(p - snapshot.htf_pivot) / p <= 0.0075) ||
                (snapshot.htf_support?.[0] && Math.abs(p - snapshot.htf_support[0]) / p <= 0.0075) ||
                (snapshot.htf_resistance?.[0] && Math.abs(p - snapshot.htf_resistance[0]) / p <= 0.0075) ||
                (snapshot.vah_price && Math.abs(p - snapshot.vah_price) / p <= 0.0075) ||
                (snapshot.val_price && Math.abs(p - snapshot.val_price) / p <= 0.0075) ||
                (snapshot.poc_price && Math.abs(p - snapshot.poc_price) / p <= 0.0075)
              );

              const hasConfluenceTrigger = hasTrend || hasPattern || hasDivergence || hasSRFlip || hasAsianSweep || hasUnfilledGap || hasSMCZone || hasMacroNews || hasVolumeSurge || isNearPivots;

              if (!hasConfluenceTrigger && (snapshot.adx_14 == null || snapshot.adx_14 < 18) && (snapshot.volume_regime === "ANEMIC" || (snapshot.volume_ratio != null && snapshot.volume_ratio < 0.6))) {
                const rejectReason = `Zero-Token Pre-Filter: Market in dead consolidation (ADX ${snapshot.adx_14?.toFixed(1) ?? 'N/A'} < 18, anemic volume, no SMC/Fib/S-R/divergence confluence). LLM skipped.`;
                console.log(`[Deterministic Filter] Discarding ${symbol}: ${rejectReason}`);
                sendEvent({ type: 'progress', message: `[Deterministic Filter] ${symbol}: Flat market (ADX < 18, no setup confluence). Skipped LLM evaluation.` });
                await insertAuditLog(supabase, {
                  actor_type: "SYSTEM",
                  action: "REJECTED_BY_DETERMINISTIC_FILTER",
                  entity_type: "research",
                  payload_json: { symbol, reason: rejectReason },
                });
                rejections.push({ symbol, reason: rejectReason, layer: "Deterministic Filter" });
                return;
              }

              // Range-Extreme Entry Filter (Auction Market Theory / Market Profile)
              // In CHOP regime, Point of Control / Midline represents market balance with zero directional edge (50/50 chop).
              // If price is within the dead middle (30% - 70% of Value Area) without an active boundary rejection or liquidity sweep, reject pre-AI.
              if (snapshot.trend_alignment === "CHOP") {
                if (snapshot.vah_price && snapshot.val_price && snapshot.vah_price > snapshot.val_price) {
                  const vaRange = snapshot.vah_price - snapshot.val_price;
                  const relativeVaPos = (snapshot.current_price - snapshot.val_price) / vaRange;
                  const hasBoundaryRejection = snapshot.candlestick_pattern && snapshot.candlestick_pattern !== "NONE";
                  const hasSweep = snapshot.asian_sweep && snapshot.asian_sweep !== "NONE";
                  const hasSRFlip = snapshot.sr_flip && (snapshot.sr_flip as any).type !== "NONE" && (snapshot.sr_flip as any).holding_confirmed;

                  // Dead middle: 30% to 70% of Value Area
                  if (relativeVaPos >= 0.30 && relativeVaPos <= 0.70 && !hasBoundaryRejection && !hasSweep && !hasSRFlip) {
                    const rejectReason = `Zero-Token Pre-Filter: Market in mid-range balance (${(relativeVaPos * 100).toFixed(0)}% of Value Area between VAL $${snapshot.val_price} and VAH $${snapshot.vah_price}). Auction Market Theory prohibits initiation at Point of Control / Midline without boundary sweep. LLM skipped.`;
                    console.log(`[Deterministic Filter] Discarding ${symbol}: ${rejectReason}`);
                    sendEvent({ type: 'progress', message: `[Deterministic Filter] ${symbol}: Mid-range balance (${(relativeVaPos * 100).toFixed(0)}% VA). Skipped LLM evaluation.` });
                    await insertAuditLog(supabase, {
                      actor_type: "SYSTEM",
                      action: "REJECTED_BY_DETERMINISTIC_FILTER",
                      entity_type: "research",
                      payload_json: { symbol, reason: rejectReason },
                    });
                    rejections.push({ symbol, reason: rejectReason, layer: "Deterministic Filter" });
                    return;
                  }
                }
              }

              // Relative Volume (RVOL) Expansion Filter
              // If relative volume is anemic (<0.65x) without an active boundary liquidity sweep, reject pre-AI.
              // Theoretical S/R flips without volume expansion in chop regimes lead to premature stop-out traps.
              if (snapshot.volume_ratio != null && snapshot.volume_ratio < 0.65 && snapshot.volume_regime === "ANEMIC") {
                const hasSweep = snapshot.asian_sweep && snapshot.asian_sweep !== "NONE";
                if (!hasSweep) {
                  const rejectReason = `Zero-Token Pre-Filter: Anemic relative volume (RVOL ${(snapshot.volume_ratio * 100).toFixed(0)}% < 65% 20-SMA). Institutional breakout/pullback follow-through requires volume expansion. LLM skipped.`;
                  console.log(`[Deterministic Filter] Discarding ${symbol}: ${rejectReason}`);
                  sendEvent({ type: 'progress', message: `[Deterministic Filter] ${symbol}: Low volume (${(snapshot.volume_ratio * 100).toFixed(0)}% RVOL). Skipped LLM.` });
                  await insertAuditLog(supabase, {
                    actor_type: "SYSTEM",
                    action: "REJECTED_BY_DETERMINISTIC_FILTER",
                    entity_type: "research",
                    payload_json: { symbol, reason: rejectReason },
                  });
                  rejections.push({ symbol, reason: rejectReason, layer: "Deterministic Filter" });
                  return;
                }
              }

              // Pre-AI Structural Geometry Hurdle Floor
              // If the immediate distance from current price to the nearest opposing major level is suffocated (< 0.75x ATR), the structural headroom is insufficient.
              if (snapshot.atr_14 && snapshot.atr_14 > 0 && snapshot.current_price && snapshot.htf_pivot) {
                const p = snapshot.current_price;
                const atr = snapshot.atr_14;
                const distToPivot = Math.abs(p - snapshot.htf_pivot);
                const isOpposingTrend = (snapshot.trend_alignment.startsWith("BULLISH") && p < snapshot.htf_pivot) ||
                                        (snapshot.trend_alignment.startsWith("BEARISH") && p > snapshot.htf_pivot);
                const minHurdleDist = MIN_DISTANCES[symbol] || 0;
                if (isOpposingTrend && (distToPivot < (0.75 * atr) || (minHurdleDist > 0 && distToPivot < minHurdleDist))) {
                  const rejectReason = `Zero-Token Pre-Filter: Structural headroom suffocated by Central Pivot ($${snapshot.htf_pivot}). Distance to hurdle (${distToPivot.toFixed(2)}) < min required threshold (0.75x ATR: ${(0.75 * atr).toFixed(2)}, Min Hurdle: ${minHurdleDist}). LLM skipped.`;
                  console.log(`[Deterministic Filter] Discarding ${symbol}: ${rejectReason}`);
                  sendEvent({ type: 'progress', message: `[Deterministic Filter] ${symbol}: Compressed headroom to Pivot (${distToPivot.toFixed(2)}). Skipped LLM.` });
                  await insertAuditLog(supabase, {
                    actor_type: "SYSTEM",
                    action: "REJECTED_BY_DETERMINISTIC_FILTER",
                    entity_type: "research",
                    payload_json: { symbol, reason: rejectReason },
                  });
                  rejections.push({ symbol, reason: rejectReason, layer: "Deterministic Filter" });
                  return;
                }
              }

              // Pre-AI Price Extension & Anti-Chasing Filter
              // Institutional auction market theory dictates accumulating in discount (<50% equilibrium) and distributing in premium.
              // Initiating setups after >40% of the impulse expansion toward target has elapsed results in chasing late momentum.
              if (snapshot.current_price && snapshot.recent_swing_high && snapshot.recent_swing_low) {
                const p = snapshot.current_price;
                const isBullish = snapshot.trend_alignment.startsWith("BULLISH") || snapshot.htf_trend === "BULLISH";
                const isBearish = snapshot.trend_alignment.startsWith("BEARISH") || snapshot.htf_trend === "BEARISH";
                
                if (isBullish && snapshot.recent_swing_high > snapshot.recent_swing_low) {
                  const swingOrigin = snapshot.recent_swing_low;
                  const swingTarget = snapshot.recent_swing_high;
                  const swingSpan = swingTarget - swingOrigin;
                  const progress = (p - swingOrigin) / swingSpan;
                  
                  const inDiscountPullback = Boolean(
                    (snapshot.bullish_fvg_50pct && Math.abs(p - snapshot.bullish_fvg_50pct) / p <= 0.003) ||
                    (snapshot.sr_flip && (snapshot.sr_flip as any).holding_confirmed)
                  );
                  if (progress > 0.40 && !inDiscountPullback) {
                    const rejectReason = `Zero-Token Pre-Filter: Setup is extended (${(progress * 100).toFixed(0)}% progression from swing low $${swingOrigin} to high $${swingTarget}). Anti-chasing filter requires pullback into discount before entry. LLM skipped.`;
                    console.log(`[Deterministic Filter] Discarding ${symbol}: ${rejectReason}`);
                    sendEvent({ type: 'progress', message: `[Deterministic Filter] ${symbol}: Extended (${(progress * 100).toFixed(0)}% to target). Skipped LLM.` });
                    await insertAuditLog(supabase, {
                      actor_type: "SYSTEM",
                      action: "REJECTED_BY_DETERMINISTIC_FILTER",
                      entity_type: "research",
                      payload_json: { symbol, reason: rejectReason },
                    });
                    rejections.push({ symbol, reason: rejectReason, layer: "Deterministic Filter" });
                    return;
                  }
                } else if (isBearish && snapshot.recent_swing_high > snapshot.recent_swing_low) {
                  const swingOrigin = snapshot.recent_swing_high;
                  const swingTarget = snapshot.recent_swing_low;
                  const swingSpan = swingOrigin - swingTarget;
                  const progress = (swingOrigin - p) / swingSpan;

                  const inPremiumPullback = Boolean(
                    (snapshot.bearish_fvg_50pct && Math.abs(p - snapshot.bearish_fvg_50pct) / p <= 0.003) ||
                    (snapshot.sr_flip && (snapshot.sr_flip as any).holding_confirmed)
                  );
                  if (progress > 0.40 && !inPremiumPullback) {
                    const rejectReason = `Zero-Token Pre-Filter: Setup is extended (${(progress * 100).toFixed(0)}% progression from swing high $${swingOrigin} to low $${swingTarget}). Anti-chasing filter requires pullback into premium before short entry. LLM skipped.`;
                    console.log(`[Deterministic Filter] Discarding ${symbol}: ${rejectReason}`);
                    sendEvent({ type: 'progress', message: `[Deterministic Filter] ${symbol}: Extended (${(progress * 100).toFixed(0)}% to target). Skipped LLM.` });
                    await insertAuditLog(supabase, {
                      actor_type: "SYSTEM",
                      action: "REJECTED_BY_DETERMINISTIC_FILTER",
                      entity_type: "research",
                      payload_json: { symbol, reason: rejectReason },
                    });
                    rejections.push({ symbol, reason: rejectReason, layer: "Deterministic Filter" });
                    return;
                  }
                }
              }

              // Pre-AI Geometric Risk:Reward Hard Gate (1:1.75 Minimum Floor)
              // Pure TypeScript calculation before calling LLM. Eliminates sub-1.0 R:R anomalies (like 0.56:1 or 0.65:1).
              if (snapshot.current_price) {
                const p = snapshot.current_price;
                const isBullish = snapshot.trend_alignment.startsWith("BULLISH") || snapshot.htf_trend === "BULLISH";
                const isBearish = snapshot.trend_alignment.startsWith("BEARISH") || snapshot.htf_trend === "BEARISH";
                const atr = snapshot.atr_14 || (p * 0.005);

                const candidateEntry = p;
                const candidateSl = isBullish
                  ? (snapshot.safe_long_stop_loss || (snapshot.recent_swing_low ? snapshot.recent_swing_low - 0.25 * atr : p - 1.25 * atr))
                  : (snapshot.safe_short_stop_loss || (snapshot.recent_swing_high ? snapshot.recent_swing_high + 0.25 * atr : p + 1.25 * atr));

                // Check Account-Aware Stop Bound (Max equity cap at 0.01 lot) with Pullback Solver Feasibility
                const stopBoundCheck = validateAccountStopBounds(symbol, candidateEntry, candidateSl, livePortfolioCapital, liveRiskPerTradePct);
                if (!stopBoundCheck.valid) {
                  const compliantCheck = solveAccountCompliantEntry(
                    symbol,
                    candidateSl,
                    isBullish ? "LONG" : "SHORT",
                    p,
                    atr,
                    livePortfolioCapital,
                    liveRiskPerTradePct,
                    0.75
                  );
                  if (!compliantCheck.achievable) {
                    console.log(`[Deterministic Filter] Discarding ${symbol}: ${stopBoundCheck.reason}`);
                    sendEvent({ type: 'progress', message: `[Deterministic Filter] ${symbol}: Stop exceeds ${(liveRiskPerTradePct * 100).toFixed(1)}% account equity cap and limit entry unachievable. Skipped LLM.` });
                    await insertAuditLog(supabase, {
                      actor_type: "SYSTEM",
                      action: "REJECTED_BY_DETERMINISTIC_FILTER",
                      entity_type: "research",
                      payload_json: { symbol, reason: stopBoundCheck.reason },
                    });
                    rejections.push({ symbol, reason: stopBoundCheck.reason || "Account stop bound exceeded", layer: "Deterministic Filter" });
                    return;
                  } else {
                    console.log(`[Deterministic Filter] [${symbol}] Spot stop exceeds bound, but discount Limit Entry ($${compliantCheck.compliantEntry}) is achievable (${compliantCheck.offsetAtrMultiple.toFixed(2)}x ATR). Retaining candidate for AI evaluation.`);
                  }
                }

                // Check immediate opposing structural boundary / target ceiling
                const candidateTarget = isBullish
                  ? (snapshot.htf_resistance?.[0] || snapshot.trend_channel?.upper_line || (snapshot.htf_pivot && snapshot.htf_pivot > p ? snapshot.htf_pivot : null))
                  : (snapshot.htf_support?.[0] || snapshot.trend_channel?.lower_line || (snapshot.htf_pivot && snapshot.htf_pivot < p ? snapshot.htf_pivot : null));

                if (candidateTarget && candidateSl) {
                  const riskDist = Math.abs(candidateEntry - candidateSl);
                  const rewardDist = isBullish ? (candidateTarget - candidateEntry) : (candidateEntry - candidateTarget);
                  if (rewardDist > 0 && riskDist > 0) {
                    const plannedRR = rewardDist / riskDist;
                    if (plannedRR < 1.75) {
                      const rejectReason = `Zero-Token Pre-Filter: Structural R:R hurdle insufficient (1:${plannedRR.toFixed(2)} < 1:1.75 institutional floor). Immediate opposing hurdle at $${candidateTarget.toFixed(3)} suffocates target headroom. LLM skipped.`;
                      console.log(`[Deterministic Filter] Discarding ${symbol}: ${rejectReason}`);
                      sendEvent({ type: 'progress', message: `[Deterministic Filter] ${symbol}: Structural R:R (1:${plannedRR.toFixed(2)}) < 1:1.75. Skipped LLM.` });
                      await insertAuditLog(supabase, {
                        actor_type: "SYSTEM",
                        action: "REJECTED_BY_DETERMINISTIC_FILTER",
                        entity_type: "research",
                        payload_json: { symbol, reason: rejectReason },
                      });
                      rejections.push({ symbol, reason: rejectReason, layer: "Deterministic Filter" });
                      return;
                    }
                  }
                }
              }
            }

            // LAYER B: Cognitive Guard (Senior Risk Officer)

            let evaluation;
            try {
              console.log(`[Layer B: Cognitive Guard] Requesting AI evaluation for ${symbol}...`);
              sendEvent({ type: 'progress', message: `[Layer B: AI Risk Officer] Evaluating institutional rationale and key levels for ${snapshot.trend_alignment} setup...` });
              evaluation = await evaluateOpportunity(symbol, snapshot, timeframe, historicalMemory);
              
              // --- SHADOW LEDGER: Log raw AI prediction instantly ---
              if (evaluation && evaluation.recommended_direction !== "NONE") {
                 let rawEntry = Number(evaluation.execution_parameters?.suggested_entry_price);
                 let rawTP = Number(evaluation.execution_parameters?.suggested_take_profit);
                 let rawSL: number | null = Number(evaluation.execution_parameters?.suggested_stop_loss) || null;
                 
                 // Fallback to snapshot if AI omitted them
                 if (!rawEntry) rawEntry = snapshot.current_price;
                 if (!rawSL) rawSL = evaluation.recommended_direction === "LONG" ? (snapshot.safe_long_stop_loss || null) : (snapshot.safe_short_stop_loss || null);
                 
                 try {
                   await supabase.from("shadow_ledger").insert({
                      symbol: symbol,
                      timeframe: timeframe.toLowerCase(),
                      side: evaluation.recommended_direction,
                      entry_price: rawEntry,
                      take_profit: rawTP || null,
                      stop_loss: rawSL || null,
                      status: "PENDING"
                   });
                 } catch (err: any) {
                   console.error(`[Shadow Ledger] Failed to insert raw signal for ${symbol}: ${err?.message}`);
                 }
              }
            } catch (err: any) {
              console.error(`[Layer B Error] AI evaluation failed for ${symbol}: ${err.message}`);
              sendEvent({ type: 'progress', message: `[Layer B: AI Risk Officer] Evaluation failed: ${err.message}` });
              const isQuotaError = err.message?.includes("no credits remaining") || err.message?.includes("credit_balance_exhausted") || err.message?.includes("insufficient_quota");
              await insertAuditLog(supabase, {
                actor_type: "SYSTEM",
                action: isQuotaError ? "AI_QUOTA_EXHAUSTED" : "API_TIMEOUT",
                entity_type: "research",
                payload_json: { symbol, reason: isQuotaError ? "OpenAI credit balance exhausted" : "OpenAI evaluation failed or timed out", error: err.message },
              });
              rejections.push({
                symbol,
                reason: `AI Evaluation Error: ${err.message}`,
                layer: "B"
              });
              return;
            }

            // Only an explicit LONG/SHORT is a tradeable verdict (undefined/garbage from the LLM is not).
            let is_valid = evaluation.recommended_direction === "LONG" || evaluation.recommended_direction === "SHORT";
            
            // True bidirectional fallback: Anchor direction to HTF macro trend first, then intraday structure
            const rsi = snapshot.rsi_14 ?? 50;
            const bbUpper = snapshot.bb_upper ?? Infinity;
            const bbLower = snapshot.bb_lower ?? 0;
            const price = snapshot.current_price;
            const nearLowerBB = bbLower > 0 && Math.abs(price - bbLower) / bbLower < 0.005;
            const nearUpperBB = bbUpper < Infinity && Math.abs(price - bbUpper) / bbUpper < 0.005;
            
            let fallbackSide: 'LONG' | 'SHORT';
            if (snapshot.htf_trend === 'BEARISH' || snapshot.trend_alignment.startsWith('BEARISH')) {
              fallbackSide = 'SHORT';
            } else if (snapshot.htf_trend === 'BULLISH' || snapshot.trend_alignment.startsWith('BULLISH')) {
              fallbackSide = 'LONG';
            } else if (rsi > 60 || nearUpperBB) {
              fallbackSide = 'SHORT';
            } else {
              fallbackSide = 'LONG';
            }
            
            let dbSide = (!is_valid) ? fallbackSide : evaluation.recommended_direction;
            
            // Coerce before formatting: LLM/snapshot values may arrive as strings or null.
            const toPrice3 = (...candidates: unknown[]) => {
              for (const c of candidates) {
                const n = Number(c);
                if (c !== null && c !== undefined && c !== "" && Number.isFinite(n) && n > 0) return Number(n.toFixed(3));
              }
              return NaN;
            };
            let entry_price = toPrice3(evaluation.execution_parameters?.suggested_entry_price, snapshot.current_price);
            let stop_loss = toPrice3(evaluation.execution_parameters?.suggested_stop_loss, dbSide === "LONG" ? snapshot.safe_long_stop_loss : snapshot.safe_short_stop_loss);
            // --- TRUST AI STRUCTURAL STOPS (No Dynamic ATR Override) ---
            
            // === MACRO SCOUT FUNDAMENTAL CONFLUENCE FETCH ===
            let pendingDayNewsSide: string | null = null;
            let pendingDayNewsNarrative: string | null = null;
            if (is_valid) {
              try {
                const { data: newsRows } = await supabase
                  .from("market_context")
                  .select("macro_bias, narrative")
                  .eq("symbol", symbol)
                  .eq("agent_persona", "MACRO_SCOUT")
                  .gt("expires_at", new Date().toISOString())
                  .order("created_at", { ascending: false })
                  .limit(1);

                let effectiveNews = newsRows?.[0];
                if (!effectiveNews) {
                  // Inter-Asset Macro Correlation Fallback (UKOIL <-> USOIL, XAGUSD <-> XAUUSD)
                  const correlatedPeer = (symbol === "UKOIL" || symbol === "BRENT") ? "USOIL"
                    : (symbol === "USOIL" || symbol === "WTI") ? "UKOIL"
                    : (symbol === "XAGUSD" || symbol === "SILVER") ? "XAUUSD"
                    : (symbol === "XAUUSD" || symbol === "GOLD") ? "XAGUSD"
                    : null;
                  if (correlatedPeer) {
                    const { data: peerRows } = await supabase
                      .from("market_context")
                      .select("macro_bias, narrative")
                      .eq("symbol", correlatedPeer)
                      .eq("agent_persona", "MACRO_SCOUT")
                      .gt("expires_at", new Date().toISOString())
                      .order("created_at", { ascending: false })
                      .limit(1);
                    effectiveNews = peerRows?.[0];
                  }
                }

                if (effectiveNews?.macro_bias) {
                  pendingDayNewsSide = effectiveNews.macro_bias === "BULLISH" ? "LONG" : (effectiveNews.macro_bias === "BEARISH" ? "SHORT" : null);
                  pendingDayNewsNarrative = effectiveNews.narrative;
                }

                // Ingest S-Tier Macro Swing Drilldown context if pending
                if (!pendingDayNewsSide) {
                  const { data: drilldownRows } = await supabase
                    .from("market_context")
                    .select("id, macro_bias, narrative")
                    .eq("symbol", symbol)
                    .eq("agent_persona", "MACRO_SWING_DRILLDOWN")
                    .gt("expires_at", new Date().toISOString())
                    .order("created_at", { ascending: false })
                    .limit(1);

                  if (drilldownRows && drilldownRows.length > 0) {
                    const dd = drilldownRows[0];
                    pendingDayNewsSide = dd.macro_bias === "BULLISH" ? "LONG" : (dd.macro_bias === "BEARISH" ? "SHORT" : null);
                    pendingDayNewsNarrative = `[Macro Swing S-Tier Drilldown]: ${dd.narrative}`;
                    console.log(`[${symbol}] Ingested S-Tier Macro Swing Drilldown context: ${pendingDayNewsSide}`);
                  }
                }
              } catch (err: any) {
                console.warn(`[Macro Scout Check] ${symbol}: ${err.message}`);
              }
            }

            // === QUANTITATIVE MULTI-FACTOR CONFIDENCE SCORING ===
            const quantResult = computeQuantitativeConfidenceScore({
              direction: dbSide,
              snapshot,
              htfTrend: snapshot.htf_trend,
              macroBias: pendingDayNewsSide ? (pendingDayNewsSide === "LONG" ? "BULLISH" : "BEARISH") : null,
              rawAiConfidence: evaluation.confidence_score,
            });
            let confidence_score = quantResult.score;
            console.log(`[Layer B] [${symbol}] Quantitative Confidence: ${confidence_score}% (${quantResult.breakdown})`);
            sendEvent({ type: 'progress', message: `[${symbol}] Quant Confidence: ${confidence_score}% (${quantResult.breakdown})` });

            let tier = "C-Tier";
            if (confidence_score >= 90) tier = "S-Tier";
            else if (confidence_score >= 80) tier = "A-Tier";
            else if (confidence_score >= 70) tier = "B-Tier";
            
            const rationaleObj = evaluation.institutional_rationale || {};
            let institutional_rationale = [
              `[${tier}] [${evaluation.market_structure} -> ${evaluation.strategy_applied}]`,
              rationaleObj.directional_bias,
              rationaleObj.execution_trigger,
              rationaleObj.invalidation_point,
              rationaleObj.take_profit_target,
              rationaleObj.fundamental_alignment
            ].filter(Boolean).join(" ");

            console.log(`[Layer B: Cognitive Guard] AI Response for ${symbol}: Valid Setup = ${is_valid}, Direction = ${evaluation.recommended_direction}`);
            console.log(`[Layer B] AI Rationale: ${institutional_rationale}`);

            // --- OVERRIDE: HTF TREND & ADX FILTER FOR MEAN REVERSION & BOUNDARY FADES ---
            const meanReversionStrategies = ["MEAN_REVERSION", "RANGE_BOUNDARY_FADE", "BOUNDARY_REJECTION_SCALP", "ASIAN_RANGE_SWEEP", "CONTRARIAN_SCALP", "CONTRARIAN_MEAN_REVERSION"];
            if (is_valid && meanReversionStrategies.includes(evaluation.strategy_applied)) {
              const htfOpposing = (snapshot.htf_trend && snapshot.htf_trend !== "CHOP" && (
                (evaluation.recommended_direction === "LONG" && snapshot.htf_trend === "BEARISH") ||
                (evaluation.recommended_direction === "SHORT" && snapshot.htf_trend === "BULLISH")
              ));
              if (snapshot.adx_14 && snapshot.adx_14 >= 22) {
                is_valid = false;
                institutional_rationale = `Execution Desk Rejected: Cannot fade high-momentum trend (ADX ${snapshot.adx_14.toFixed(1)} >= 22). Mean reversion strictly requires low-momentum consolidation (ADX < 20).`;
              } else if (htfOpposing) {
                is_valid = false;
                institutional_rationale = `Execution Desk Rejected: Counter-trend mean reversion against confirmed Higher Timeframe trend (${snapshot.htf_trend}) is strictly forbidden.`;
              } else {
                // Microstructure shift confirmation: Must have S/R Flip, Reversal Candle, Liquidity Sweep, or confirmed CHoCH
                const hasSRFlip = Boolean(snapshot.sr_flip && (snapshot.sr_flip as any).holding_confirmed);
                const hasReversalCandle = Boolean(snapshot.candlestick_pattern && ["HAMMER", "BULLISH_ENGULFING", "SHOOTING_STAR", "BEARISH_ENGULFING", "PINBAR", "DOJI"].includes(snapshot.candlestick_pattern));
                const hasSweep = Boolean(snapshot.asian_sweep && snapshot.asian_sweep !== "NONE");
                const hasChoch = Boolean(
                  snapshot.change_of_character && (
                    (evaluation.recommended_direction === "LONG" && snapshot.change_of_character.type === "BULLISH_CHOCH") ||
                    (evaluation.recommended_direction === "SHORT" && snapshot.change_of_character.type === "BEARISH_CHOCH")
                  )
                );

                if (!hasSRFlip && !hasReversalCandle && !hasSweep && !hasChoch) {
                  is_valid = false;
                  institutional_rationale = `Execution Desk Rejected: Mean reversion / boundary fade on ${symbol} lacks micro-structure confirmation (No confirmed S/R Flip, Reversal Candle, Liquidity Sweep, or Change of Character CHoCH). Unconfirmed turn vetoed.`;
                  console.log(`[Layer B] [CHoCH Gate] ${symbol}: Discarded unconfirmed mean reversion.`);
                }
              }
            }

            // --- INTRADAY PIVOT SESSION ALIGNMENT GUARD ---
            // Floor Trader Pivots govern intraday control. When price is below Central Daily Pivot, net order flow is seller-controlled.
            // Buying below Central Pivot requires structural extreme support (S1/S2/HTF support), a bullish liquidity sweep, or confirmed bullish S/R flip.
            // Shorting above Central Pivot requires structural extreme resistance (R1/R2/HTF resistance), a bearish liquidity sweep, or confirmed bearish S/R flip.
            if (is_valid && snapshot.htf_pivot && snapshot.current_price) {
              const p = snapshot.current_price;
              const pivot = snapshot.htf_pivot;
              const isLongBelowPivot = evaluation.recommended_direction === "LONG" && p < (pivot * 0.9985); // > 0.15% below pivot
              const isShortAbovePivot = evaluation.recommended_direction === "SHORT" && p > (pivot * 1.0015); // > 0.15% above pivot

              if (isLongBelowPivot) {
                const nearSupport = Boolean(snapshot.htf_support?.[0] && Math.abs(p - snapshot.htf_support[0]) / p <= 0.0075);
                const hasBullishSweep = snapshot.asian_sweep === "SWEPT_LOW";
                const hasBullishSRFlip = Boolean(snapshot.sr_flip && (snapshot.sr_flip as any).type === "BULLISH_SR_FLIP" && (snapshot.sr_flip as any).holding_confirmed);
                const isOversoldExtreme = Boolean(snapshot.rsi_14 && snapshot.rsi_14 <= 30);

                if (!nearSupport && !hasBullishSweep && !hasBullishSRFlip && !isOversoldExtreme) {
                  is_valid = false;
                  institutional_rationale = `Execution Desk Rejected: Sub-Pivot Long Trap. Price ($${p.toFixed(2)}) is trading below Central Pivot ($${pivot.toFixed(2)}) under intraday seller control without structural S1/S2 extreme support, low liquidity sweep, or bullish S/R flip confluence.`;
                  console.log(`[Layer B] [Pivot Alignment Guard] ${symbol}: Discarded counter-pivot Long.`);
                }
              } else if (isShortAbovePivot) {
                const nearResistance = Boolean(snapshot.htf_resistance?.[0] && Math.abs(p - snapshot.htf_resistance[0]) / p <= 0.0075);
                const hasBearishSweep = snapshot.asian_sweep === "SWEPT_HIGH";
                const hasBearishSRFlip = Boolean(snapshot.sr_flip && (snapshot.sr_flip as any).type === "BEARISH_SR_FLIP" && (snapshot.sr_flip as any).holding_confirmed);
                const isOverboughtExtreme = Boolean(snapshot.rsi_14 && snapshot.rsi_14 >= 70);

                if (!nearResistance && !hasBearishSweep && !hasBearishSRFlip && !isOverboughtExtreme) {
                  is_valid = false;
                  institutional_rationale = `Execution Desk Rejected: Super-Pivot Short Trap. Price ($${p.toFixed(2)}) is trading above Central Pivot ($${pivot.toFixed(2)}) under intraday buyer control without structural R1/R2 extreme resistance, high liquidity sweep, or bearish S/R flip confluence.`;
                  console.log(`[Layer B] [Pivot Alignment Guard] ${symbol}: Discarded counter-pivot Short.`);
                }
              }
            }

            // --- CROSS-ASSET CONTRADICTORY CORRELATION GUARD ---
            if (is_valid && openCorrelatedTrades.length > 0) {
              const opposingTrades = openCorrelatedTrades.filter(t => t.side !== evaluation.recommended_direction);
              if (opposingTrades.length > 0) {
                const peerDesc = opposingTrades.map(t => `${t.symbol} ${t.side}`).join(", ");
                is_valid = false;
                institutional_rationale = `Execution Desk Rejected: Contradictory signal against open highly correlated position (${peerDesc}). Institutional portfolio governance prohibits opposing correlated exposure.`;
                console.log(`[Layer B] [Correlation Guard] Discarded contradictory setup on ${symbol} against ${peerDesc}.`);
              }
            }

            // --- DUAL INDICATOR DIVERGENCE CONFLICT VETO ---
            // If both RSI and MACD show conflicting divergence against the trade direction, reject counter-divergence entries to avoid exhaustion traps
            if (is_valid && snapshot.rsi_divergence && snapshot.macd_divergence) {
              const rsiDiv = snapshot.rsi_divergence;
              const macdDiv = snapshot.macd_divergence;
              const isLongOpposing = evaluation.recommended_direction === "LONG" &&
                (rsiDiv.includes("BEARISH") && macdDiv.includes("BEARISH"));
              const isShortOpposing = evaluation.recommended_direction === "SHORT" &&
                (rsiDiv.includes("BULLISH") && macdDiv.includes("BULLISH"));

              if (isLongOpposing || isShortOpposing) {
                const hasSRFlip = Boolean(snapshot.sr_flip && (snapshot.sr_flip as any).holding_confirmed);
                const hasReversalCandle = Boolean(snapshot.candlestick_pattern && ["HAMMER", "BULLISH_ENGULFING", "SHOOTING_STAR", "BEARISH_ENGULFING", "PINBAR"].includes(snapshot.candlestick_pattern));

                // --- ADAPTIVE RETEST LIMIT PROTOCOL FOR PARABOLIC IMPULSE DIVERGENCE ---
                // When dual opposing divergence flags momentum exhaustion after a macro impulse (e.g. Oil surging on war headlines),
                // market orders at highs are retail exhaustion traps. However, institutional order flow anticipates the mean-reverting
                // retest of broken resistance (S/R flip) or FVG discount. Instead of discarding the setup, convert into an Adaptive
                // Pullback Limit Order resting at the structural retest level to capture the secondary continuation wave with high R:R.
                const flipLevel = (snapshot.sr_flip && (snapshot.sr_flip as any).flip_level) ? Number((snapshot.sr_flip as any).flip_level) : null;
                const fvgRetest = isLongOpposing ? (snapshot.bullish_fvg_50pct || null) : (snapshot.bearish_fvg_50pct || null);
                const structuralAnchor = flipLevel || fvgRetest;
                const currentPrice = snapshot.current_price;
                const atrVal = snapshot.atr_14 || Math.abs(currentPrice * 0.005);

                const isAnchorValidForPullback = structuralAnchor && (
                  isLongOpposing ? (structuralAnchor < currentPrice && (currentPrice - structuralAnchor) <= (atrVal * 3.5))
                                 : (structuralAnchor > currentPrice && (structuralAnchor - currentPrice) <= (atrVal * 3.5))
                );

                if (isAnchorValidForPullback) {
                  console.log(`[Layer B] [Divergence Retest Solver] ${symbol}: Dual divergence detected at highs. Converting to Pullback Limit @ ${structuralAnchor} (S/R Flip / FVG discount).`);
                  sendEvent({ type: 'progress', message: `[Divergence Retest Solver] ${symbol}: Dual momentum divergence at highs. Converted to Pullback Limit @ ${structuralAnchor} at structural retest.` });

                  entry_price = Number(structuralAnchor.toFixed(3));
                  stop_loss = isLongOpposing
                    ? Number((entry_price - (atrVal * 1.25)).toFixed(3))
                    : Number((entry_price + (atrVal * 1.25)).toFixed(3));

                  institutional_rationale += ` [Adaptive Retest Solver: Dual momentum divergence (${rsiDiv} & ${macdDiv}) flagged exhaustion at market highs. Re-anchored entry to structural retest Limit @ $${entry_price} with SL @ $${stop_loss} to capture secondary impulse with institutional R:R].`;
                  is_valid = true;
                } else if (!hasSRFlip || !hasReversalCandle) {
                  is_valid = false;
                  institutional_rationale = `Execution Desk Rejected: Dual Momentum Divergence Conflict. Both RSI (${rsiDiv}) and MACD (${macdDiv}) indicate institutional exhaustion against ${evaluation.recommended_direction}. Fading dual divergence requires confirmed S/R flip or FVG retest level.`;
                  console.log(`[Layer B] [Divergence Veto] ${symbol}: Discarded setup due to dual opposing momentum divergence without valid retest anchor.`);
                }
              }
            }

            // --- DETERMINISTIC TREND & DIVERGENCE ALIGNMENT GATE (Elder/Minervini Protocol) ---
            if (is_valid) {
              const isHtfBullish = snapshot.htf_trend === "BULLISH" || snapshot.trend_alignment?.startsWith("BULLISH");
              const isHtfBearish = snapshot.htf_trend === "BEARISH" || snapshot.trend_alignment?.startsWith("BEARISH");
              const hasBullishDivergence = snapshot.macd_divergence?.includes("BULLISH") || snapshot.rsi_divergence?.includes("BULLISH");
              const hasBearishDivergence = snapshot.macd_divergence?.includes("BEARISH") || snapshot.rsi_divergence?.includes("BEARISH");

              if (evaluation.recommended_direction === "SHORT" && isHtfBullish && hasBullishDivergence) {
                is_valid = false;
                institutional_rationale = `Deterministic Alignment Veto: Proposing SHORT directly opposes confirmed BULLISH Higher Timeframe Trend and BULLISH Momentum Divergence (${snapshot.macd_divergence || snapshot.rsi_divergence}). Counter-trend exhaustion trap vetoed.`;
                console.log(`[Layer B] [Alignment Veto] ${symbol}: Discarded counter-trend short.`);
              } else if (evaluation.recommended_direction === "LONG" && isHtfBearish && hasBearishDivergence) {
                is_valid = false;
                institutional_rationale = `Deterministic Alignment Veto: Proposing LONG directly opposes confirmed BEARISH Higher Timeframe Trend and BEARISH Momentum Divergence (${snapshot.macd_divergence || snapshot.rsi_divergence}). Counter-trend falling knife trap vetoed.`;
                console.log(`[Layer B] [Alignment Veto] ${symbol}: Discarded counter-trend long.`);
              }
            }

            // --- HARD STOP-LOSS GATE: never publish a signal without a usable stop on the loss side ---
            if (is_valid) {
              const slCheck = validateStopLoss(dbSide, entry_price, stop_loss);
              if (!slCheck.valid) {
                is_valid = false;
                institutional_rationale = `Execution Desk Rejected: invalid stop-loss plan (${slCheck.reason}).`;
              }
            }

            if (!is_valid || confidence_score < 70) {
              let rejectReason = "";
              if (evaluation.recommended_direction === "REQUIRE_LTF_DRILLDOWN") {
                const targetDirection = (snapshot.trend_alignment.startsWith("BULLISH") || snapshot.htf_trend === "BULLISH") ? "LONG" : "SHORT";
                rejectReason = `LTF_ENTRY_WAIT: Macro trend is ${targetDirection} but 30m chart lacks precision entry. Queued to Sniper watchlist for 5m drilldown.`;
                
                const expiresAt = new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString();
                
                await supabase.from("trade_watchlists").update({ status: 'CANCELLED' }).eq('symbol', symbol).eq('status', 'WATCHING');
                await supabase.from("trade_watchlists").insert({
                  symbol,
                  direction: targetDirection,
                  status: "WATCHING",
                  macro_score: String(confidence_score),
                  source_agent: "agent-day",
                  current_price: snapshot.current_price,
                  context: {
                    ...snapshot,
                    bullish_fvg_50pct: snapshot.bullish_fvg_50pct,
                    bearish_fvg_50pct: snapshot.bearish_fvg_50pct,
                    bullish_ob_50pct: snapshot.bullish_ob_50pct,
                    bearish_ob_50pct: snapshot.bearish_ob_50pct,
                  },
                  expires_at: expiresAt
                });
              } else {
                rejectReason = !is_valid 
                  ? institutional_rationale 
                  : `AI Confidence Score (${confidence_score}) below 70 threshold.`;
              }
                
              console.log(`[Layer B: Cognitive Guard] SKIPPED / C-TIER ${symbol} by AI Risk Officer: ${rejectReason}`);
              sendEvent({ type: 'progress', message: `[Layer B: AI Risk Officer] Skipped ${symbol}: ${rejectReason}` });
              await insertAuditLog(supabase, {
                actor_type: "SYSTEM",
                action: "REJECTED_BY_AI",
                entity_type: "research",
                payload_json: { symbol, reason: rejectReason, context: snapshot },
              });
              rejections.push({
                symbol,
                reason: rejectReason,
                layer: "Cognitive AI"
              });

              // Hive Mind: Reset HFT bias on major AI rejection
              await pingHFTDirector(symbol, "NEUTRAL");
              return;
            }

            console.log(`[Layer B: Cognitive Guard] APPROVED ${symbol} by AI Risk Officer.`);
            sendEvent({ type: 'progress', message: `[Layer B: Cognitive Guard] APPROVED by AI Risk Officer.` });

            // LAYER C: Structural Risk/Reward Validation
            // --- MANDATORY DYNAMIC ATR STOP FLOOR (1.25x ATR on 30m) ---
            const minSlDist = Math.max((snapshot.atr_14 || Math.abs(entry_price * 0.005)) * 1.25, snapshot.current_price * 0.0010);
            const currentSlDist = Math.abs(entry_price - stop_loss);
            if (currentSlDist < minSlDist) {
              const widenedSl = dbSide === "LONG"
                ? Number((entry_price - minSlDist).toFixed(5))
                : Number((entry_price + minSlDist).toFixed(5));
              console.log(`[${symbol}] [Volatility Guard] SL distance (${currentSlDist.toFixed(5)}) was tighter than 1.25x ATR (${minSlDist.toFixed(5)}). Widening SL: ${stop_loss} → ${widenedSl}`);
              stop_loss = widenedSl;
              institutional_rationale += ` [Volatility Guard: Stop widened to 1.25x ATR ($${stop_loss}) to prevent wick stop-out]`;
            }
            let risk = Math.abs(entry_price - stop_loss);
            let take_profit = evaluation.execution_parameters?.suggested_take_profit;
            if (take_profit) take_profit = Number(take_profit.toFixed(3));
            
            if (!take_profit) {
               console.log(`[Layer C: Execution Desk] REJECTED ${symbol}: AI failed to provide a structural take profit.`);
               rejections.push({ symbol, reason: "Missing Take Profit parameter", layer: "Execution Desk" });
               return;
            }

            // Volatility-Normalized Minimum Take Profit Target (1.75x Risk Floor)
            const minReward = Math.max(risk * 1.75, (snapshot.atr_14 || 0) * 1.0);
            if (dbSide === "LONG" && take_profit < entry_price + minReward) {
               take_profit = Number((entry_price + minReward).toFixed(3));
            } else if (dbSide === "SHORT" && take_profit > entry_price - minReward) {
               take_profit = Number((entry_price - minReward).toFixed(3));
            }

            const reward = Math.abs(take_profit - entry_price);
            let rrRatio = risk > 0 ? (reward / risk) : 0;

            // --- OVERRIDE: CAP SCALPING R:R TO 3.5 ---
            if (rrRatio > 3.5) {
               console.log(`[Layer C: Execution Desk] OVERRIDE ${symbol}: Capping R:R from ${rrRatio.toFixed(2)} down to 3.5 max for intraday.`);
               institutional_rationale += ` [Execution Desk overrode Take Profit to hard cap 1:3.5 R:R for intraday.]`;
               if (dbSide === "LONG") {
                  take_profit = Number((entry_price + (risk * 3.5)).toFixed(3));
               } else {
                  take_profit = Number((entry_price - (risk * 3.5)).toFixed(3));
               }
               rrRatio = 3.5;
            }

            if (rrRatio < 1.20) {
               console.log(`[Layer C: Execution Desk] WARNING ${symbol}: R:R ratio (${rrRatio.toFixed(2)}) is below 1.2 optimal threshold, but publishing anyway.`);
               institutional_rationale += ` [NOTE: Structural Risk:Reward is suboptimal at 1:${rrRatio.toFixed(1)}.]`;
            }

            // Append actual math to AI rationale
            institutional_rationale += ` Execution Math: Structural target set at ${take_profit} yielding a 1:${rrRatio.toFixed(1)} Risk:Reward ratio.`;

            // === ASSET-CLASS CONTRACT MULTIPLIER & MAX DOLLAR RISK GOVERNOR (3% BUDGET) ===
            // Unknown instruments are rejected rather than sized on a guessed contract size.
            const pvResult = pointValueUsdPerLot(symbol, snapshot.current_price);
            if (!pvResult) {
              const msg = `Unknown instrument ${symbol}: no contract size / USD point value available. Setup rejected.`;
              console.log(`[${symbol}] [Origination Risk Governor] REJECTED: ${msg}`);
              rejections.push({ symbol, reason: msg, layer: "Risk Governor" });
              return;
            }
            const minLot = 0.01;
            const maxPermissibleCapitalRisk = 45.0; // 3.0% cap on $1,500 base capital
            const pointValueUsd = pvResult.pointValueUsd;

            const maxAllowableStopDistance = maxPermissibleCapitalRisk / (minLot * pointValueUsd);
            const isHighBeta = ["XAUUSD", "XAGUSD", "UKOIL", "USOIL", "BTCUSD", "ETHUSD", "US30", "NAS100", "GER30"].includes(symbol);
            const maxPermissibleEntryOffset = isHighBeta
              ? Math.max((snapshot.atr_14 || 1) * 0.60, snapshot.current_price * 0.008)
              : Math.max((snapshot.atr_14 || 1) * 0.40, snapshot.current_price * 0.004);

            if (maxAllowableStopDistance > 0 && risk > maxAllowableStopDistance) {
              const rawRisk = risk * minLot * pointValueUsd;
              const anchoredEntry = dbSide === "LONG"
                ? Number((stop_loss + maxAllowableStopDistance).toFixed(3))
                : Number((stop_loss - maxAllowableStopDistance).toFixed(3));

              if (Math.abs(anchoredEntry - snapshot.current_price) > maxPermissibleEntryOffset) {
                const msg = `Risk ($${rawRisk.toFixed(2)}) exceeds $${maxPermissibleCapitalRisk.toFixed(2)} cap at 0.01 lot minimum and entry offset (${Math.abs(anchoredEntry - snapshot.current_price).toFixed(3)}) exceeds dynamic ATR buffer (${maxPermissibleEntryOffset.toFixed(3)}). Setup rejected to preserve capital.`;
                console.log(`[${symbol}] [Origination Risk Governor] REJECTED: ${msg}`);
                sendEvent({ type: 'progress', message: `[${symbol}] REJECTED: ${msg}` });
                rejections.push({ symbol, reason: msg, layer: "Risk Governor" });
                return;
              }

              console.log(`[${symbol}] [Origination Risk Governor] Raw risk ($${rawRisk.toFixed(2)}) exceeds $${maxPermissibleCapitalRisk} cap. Anchoring entry to structural limit ($${entry_price} → ${anchoredEntry}).`);
              entry_price = anchoredEntry;
              risk = Math.abs(entry_price - stop_loss);
              institutional_rationale += ` [Origination Risk Governor: Entry anchored to $${entry_price} within tight ATR buffer so 0.01 lot dollar risk stays strictly within 3% risk cap ($${maxPermissibleCapitalRisk.toFixed(2)})]`;
            }

            const expectedReturnPct = Math.abs(take_profit - entry_price) / entry_price;
            
            const stopLossPercentage = risk / entry_price;
            let defaultStaticPct = 0.05; // 5% default for macro
            if (timeframe.toLowerCase().includes("min") || timeframe === "1H") {
              defaultStaticPct = 0.025; // 2.5% max for 1H intraday
            } else if (timeframe === "4H") {
              defaultStaticPct = 0.03; // 3% max for 4H swing
            }
            
            // Asset-class-specific ATR multipliers
            const preciousMetals = ['XAUUSD', 'XAGUSD'];
            const atrMultiplier = preciousMetals.includes(symbol) ? 3.0 : 2.0;
            
            let maxAllowedRiskPct = defaultStaticPct;
            if (snapshot.atr_14 && snapshot.current_price) {
              const dynamicAtrPct = (snapshot.atr_14 * atrMultiplier) / snapshot.current_price;
              maxAllowedRiskPct = Math.max(defaultStaticPct, dynamicAtrPct);
            }

            if (stopLossPercentage > maxAllowedRiskPct) {
              console.log(`[Layer C: Execution Desk] REJECTED ${symbol}: Stop loss percentage (${(stopLossPercentage*100).toFixed(2)}%) exceeds allowed maximum of ${(maxAllowedRiskPct*100).toFixed(2)}% for timeframe ${timeframe}.`);
              sendEvent({ type: 'progress', message: `[Layer C: Execution Desk] REJECTED: Structural mismatch. Stop loss (${(stopLossPercentage*100).toFixed(2)}%) too wide for ${timeframe}.` });
              rejections.push({
                symbol,
                reason: `Structural timeframe mismatch: A stop loss of ${(stopLossPercentage*100).toFixed(2)}% is too wide for an intraday timeframe (${timeframe}). Max allowed is ${(maxAllowedRiskPct*100).toFixed(2)}%.`,
                layer: "Execution Desk"
              });
              await supabase.from("trade_opportunities").insert({
                symbol,
                side: dbSide,
                timeframe: timeframe.toLowerCase(),
                status: "REJECTED",
                source: "agent-day",
                ai_summary: institutional_rationale,
                ai_risks: `Stop loss ${(stopLossPercentage*100).toFixed(2)}% exceeds max ${(maxAllowedRiskPct*100).toFixed(2)}%`,
                model_id: modelId,
                model_version: modelVersion,
                risk_summary: `RSI ${snapshot.rsi_14}`
              });
              return;
            }
            
            // --- LAYER C: INSTITUTIONAL TRADING CENTRAL ADAPTIVE LEVELS & R:R ENGINE ---
            const isHighMomentum = Boolean(
              (snapshot.adx_14 && snapshot.adx_14 >= 25) ||
              (snapshot.volume_ratio && snapshot.volume_ratio >= 1.20) ||
              (evaluation.strategy_applied && (evaluation.strategy_applied.includes("BREAKOUT") || evaluation.strategy_applied.includes("MOMENTUM")))
            );

            // Dynamic TP1 Momentum Scaling: Wilder's ADX >= 30 scales TP1 from 50% to 65% of target span (~1.35R-1.50R)
            const tp1Ratio = (snapshot.adx_14 && snapshot.adx_14 >= 30) ? 0.65 : 0.50;
            const initialTp1 = evaluation.execution_parameters?.take_profit_1 || Number((entry_price + (take_profit - entry_price) * tp1Ratio).toFixed(5));
            const initialTp2 = take_profit;

            // Apply institutional Trading Central levels: Solves entry pullback and adaptively expands TP2 to guarantee >= 1.75 R:R
            const tcLevels = calculateInstitutionalTradingCentralLevels(
              snapshot.current_price,
              stop_loss,
              initialTp1,
              initialTp2,
              dbSide as "LONG" | "SHORT",
              1.70,
              snapshot.atr_14 || undefined,
              isHighMomentum,
              symbol
            );

            entry_price = tcLevels.suggested_entry_price;
            stop_loss = tcLevels.pivot_point;
            let order_type: string = tcLevels.order_type;
            const finalTp1 = tcLevels.tp1;
            const finalTp2 = tcLevels.tp2;
            take_profit = finalTp2;

            const riskPoints = Math.abs(entry_price - stop_loss);
            const rewardPoints = Math.abs(finalTp2 - entry_price);
            const riskRewardRatio = riskPoints > 0 ? (rewardPoints / riskPoints) : 0;
            
            let deskRequiredRR = 1.70;

            // --- Regime Enforcement ---
            if (snapshot.trend_alignment === "CHOP") {
              const isPermittedChopStrategy = 
                evaluation.strategy_applied === "MEAN_REVERSION" || 
                evaluation.strategy_applied === "ASIAN_RANGE_SWEEP" || 
                evaluation.strategy_applied === "BOUNDARY_REJECTION_SCALP" ||
                evaluation.strategy_applied === "RANGE_BOUNDARY_FADE" ||
                evaluation.strategy_applied === "RANGE_BOUNDARY" ||
                String(evaluation.strategy_applied).toUpperCase().includes("RANGE") ||
                String(evaluation.strategy_applied).toUpperCase().includes("REVERSION");

              if (!isPermittedChopStrategy && confidence_score < 90) {
                console.log(`[Layer C: Execution Desk] REJECTED ${symbol}: Structural Regime Mismatch (Attempting non-mean-reversion in CHOP).`);
                sendEvent({ type: 'progress', message: `[Layer C: Execution Desk] REJECTED: Structural Regime Mismatch in CHOP.` });
                rejections.push({
                  symbol,
                  reason: `Structural Regime Mismatch: The market is in a CHOP regime, but the AI proposed a ${evaluation.strategy_applied} strategy. Only MEAN_REVERSION, RANGE_BOUNDARY_FADE, ASIAN_RANGE_SWEEP, or BOUNDARY_REJECTION_SCALP are structurally permitted in chop unless confidence is S-Tier.`,
                  layer: "Execution Desk"
                });
                await supabase.from("trade_opportunities").insert({
                  symbol,
                  side: dbSide,
                  timeframe: timeframe.toLowerCase(),
                  status: "REJECTED",
                  source: "agent-day",
                  ai_summary: institutional_rationale,
                  ai_risks: `Rejected by Execution Desk: Structural Regime Mismatch (${evaluation.strategy_applied} in CHOP)`,
                  model_id: modelId,
                  model_version: modelVersion,
                  risk_summary: `RSI ${snapshot.rsi_14}`
                });
                return;
              }
              // Loosen R:R strictness slightly for tight mean reversion range trades
              if (deskRequiredRR > 1.50) deskRequiredRR = 1.50;
            }

            if (riskRewardRatio < deskRequiredRR - 0.05) {
              console.log(`[Layer C: Execution Desk] REJECTED ${symbol}: Risk:Reward ratio (${riskRewardRatio.toFixed(2)}) is below the institutional minimum of ${deskRequiredRR} for Tier score ${confidence_score}.`);
              sendEvent({ type: 'progress', message: `[Layer C: Execution Desk] REJECTED: Structural mismatch. R:R ratio (${riskRewardRatio.toFixed(2)}) is below minimum of ${deskRequiredRR}.` });
              rejections.push({
                symbol,
                reason: `Structural R:R mismatch: Risk:Reward ratio is ${riskRewardRatio.toFixed(2)}, which is below the required 1:${deskRequiredRR} threshold for Target 2.`,
                layer: "Execution Desk"
              });
              await supabase.from("trade_opportunities").insert({
                symbol,
                side: dbSide,
                timeframe: timeframe.toLowerCase(),
                status: "REJECTED",
                source: "agent-day",
                ai_summary: institutional_rationale,
                ai_risks: `Rejected by Execution Desk: R:R ratio ${riskRewardRatio.toFixed(2)} < ${deskRequiredRR}`,
                model_id: modelId,
                model_version: modelVersion,
                risk_summary: `RSI ${snapshot.rsi_14}`
              });
              
              // Hive Mind: Reset HFT bias on Execution Desk structural rejection
              await pingHFTDirector(symbol, "NEUTRAL");
              return;
            } else {
              if (Math.abs(entry_price - snapshot.current_price) / snapshot.current_price > 0.0005) {
                if (dbSide === 'LONG') {
                  order_type = entry_price < snapshot.current_price ? 'BUY LIMIT' : 'BUY STOP';
                } else {
                  order_type = entry_price > snapshot.current_price ? 'SELL LIMIT' : 'SELL STOP';
                }
              }
            }

            // === PASSIVE EXECUTION: MANDATORY LIMIT ORDERS FOR PULLBACK, MEAN-REVERSION & CRYPTO ===
            // Retracement, boundary fade, mean-reversion, and all crypto trades must provide liquidity passively.
            // Crossing the spread via market orders incurs adverse selection slippage and friction.
            const isPassiveOrReversion = [
              "PULLBACK",
              "MEAN_REVERSION",
              "ASIAN_RANGE_SWEEP",
              "BOUNDARY_REJECTION_SCALP",
              "RANGE_BOUNDARY_FADE",
              "RANGE_BOUNDARY"
            ].includes(evaluation.strategy_applied) ||
            String(evaluation.strategy_applied || "").toUpperCase().includes("PULLBACK") ||
            String(evaluation.strategy_applied || "").toUpperCase().includes("REVERSION") ||
            String(evaluation.strategy_applied || "").toUpperCase().includes("RANGE") ||
            isCrypto(symbol);

            if (isPassiveOrReversion && order_type.includes("MARKET")) {
              const isLong = dbSide === "LONG";
              order_type = isLong ? "BUY LIMIT" : "SELL LIMIT";
              const atrOffset = (snapshot.atr_14 && snapshot.atr_14 > 0) ? snapshot.atr_14 * 0.05 : snapshot.current_price * 0.0005;
              
              if (isLong) {
                entry_price = (evaluation.execution_parameters?.suggested_entry_price && evaluation.execution_parameters.suggested_entry_price < snapshot.current_price)
                  ? evaluation.execution_parameters.suggested_entry_price
                  : Number((snapshot.current_price - atrOffset).toFixed(5));
              } else {
                entry_price = (evaluation.execution_parameters?.suggested_entry_price && evaluation.execution_parameters.suggested_entry_price > snapshot.current_price)
                  ? evaluation.execution_parameters.suggested_entry_price
                  : Number((snapshot.current_price + atrOffset).toFixed(5));
              }
              console.log(`[Passive Execution Desk] Converted ${symbol} (${evaluation.strategy_applied}) market entry to ${order_type} @ ${entry_price} to capture passive liquidity and prevent adverse slippage.`);
            }

            // NY Open Opening Cross Protection: Force BUY LIMIT / SELL LIMIT during 13:30-14:45 UTC to prevent market-order slippage
            const nowTime = new Date();
            const totalUtcMins = nowTime.getUTCHours() * 60 + nowTime.getUTCMinutes();
            const isNyOpenWindow = totalUtcMins >= 810 && totalUtcMins <= 885; // 13:30 - 14:45 UTC
            if (isNyOpenWindow && order_type.includes("MARKET")) {
              const isLong = dbSide === "LONG";
              order_type = isLong ? "BUY LIMIT" : "SELL LIMIT";
              const atrOffset = (snapshot.atr_14 && snapshot.atr_14 > 0) ? snapshot.atr_14 * 0.04 : snapshot.current_price * 0.0005;
              entry_price = isLong
                ? Number((snapshot.current_price - atrOffset).toFixed(5))
                : Number((snapshot.current_price + atrOffset).toFixed(5));
              console.log(`[NY Open Guard] Converted ${symbol} market entry to ${order_type} @ ${entry_price} to prevent opening-cross slippage.`);
            }

            const { data, error } = await supabase
              .from("trade_opportunities")
              .insert({
                symbol,
                side: dbSide,
                timeframe: timeframe.toLowerCase(),
                status: "APPROVED",
                source: "agent-day",
                entry_plan_json: {
                  price: entry_price,
                  order_type: order_type,
                  scaled_entries: (evaluation.execution_parameters as any)?.scaled_entries || null,
                  max_holding_bars: 20,
                  horizon_hours: 10,
                  trading_central_levels: tcLevels,
                },
                stop_plan_json: { stop: stop_loss, initial: stop_loss, atr: snapshot.atr_14 },
                take_profit_json: { tp: finalTp2, tp1: finalTp1, tp2: finalTp2 },
                risk_summary: `RSI ${snapshot.rsi_14}${snapshot.rsi_divergence && snapshot.rsi_divergence !== 'NONE' ? ` | Div: ${snapshot.rsi_divergence}` : ''}`,
                confidence: confidence_score,
                ai_summary: `${institutional_rationale}\n\n[Trading Central Adaptive Levels: Entry @ $${entry_price} (${order_type}), TP1 @ $${finalTp1}, TP2 @ $${finalTp2} (R:R 1:${tcLevels.current_rr_tp2})]`,
                ai_risks: "Managed by AI Risk Officer",
                model_id: modelId,
                model_version: modelVersion,
              })
              .select("id")
              .single();

            if (!error && data) {
              console.log(`[Success] Opportunity generated for ${symbol}: ID ${data.id}`);
              sendEvent({ type: 'progress', message: `[Success] Opportunity generated for ${symbol}` });
              
              // Hive Mind: Align HFT Director with the new macro thesis!
              await pingHFTDirector(symbol, dbSide);
              
              // Clean up any active sniper watchlists for this symbol to prevent duplicate execution
              await supabase.from("trade_watchlists").update({ status: 'CANCELLED' }).eq('symbol', symbol).eq('status', 'WATCHING');
              
              // Write bifurcated scenario tree into market_context (Trading Central standard)
              try {
                await supabase
                  .from("market_context")
                  .update({ expires_at: new Date().toISOString() })
                  .eq("symbol", symbol)
                  .eq("agent_persona", "INTRADAY_TRADER")
                  .gt("expires_at", new Date().toISOString());

                await supabase
                  .from("market_context")
                  .insert({
                    symbol,
                    agent_persona: "INTRADAY_TRADER",
                    timeframe: "30m",
                    macro_bias: dbSide === "LONG" ? "BULLISH" : "BEARISH",
                    invalidation_price: stop_loss,
                    narrative: `[Intraday Trade: ${dbSide} (Conf: ${confidence_score}%)] Entry: $${entry_price} | Pivot/SL: $${stop_loss} | TP: $${take_profit}. ${institutional_rationale}`,
                    key_levels: {
                      pivot_point: stop_loss,
                      preferred_scenario: {
                        direction: dbSide,
                        entry: entry_price,
                        targets: [finalTp1, finalTp2],
                        invalidation: stop_loss,
                      },
                      alternative_scenario: tcLevels.alternative_scenario,
                    },
                    expires_at: new Date(Date.now() + 10 * 60 * 60 * 1000).toISOString(),
                  });
              } catch (mcErr: any) {
                console.warn(`[Intraday Trader] Error updating market_context for ${symbol}:`, mcErr?.message || mcErr);
              }

              results.push({ 
                symbol, 
                id: data.id,
                order_type,
                entry_price,
                take_profit,
                stop_loss
              });

              await insertAuditLog(supabase, {
                actor_type: "SYSTEM",
                action: "TRADE_SIGNAL_APPROVED",
                entity_type: "research",
                entity_id: data.id,
                payload_json: { symbol, rationale: institutional_rationale, execution: { order_type, entry_price, stop_loss, take_profit, max_holding_bars: 20 } },
              });
            } else if (error) {
              console.error(`[Layer C: Execution Desk] FATAL DB ERROR for ${symbol}: ${error.message}`);
              sendEvent({ type: 'progress', message: `[Database] Failed to save signal for ${symbol}: ${error.message}` });
            }
          } catch (globalErr: any) {
            console.error(`[Global Error] Unexpected error processing ${symbol}: ${globalErr.message}`);
            sendEvent({ type: 'progress', message: `[System Error] ${globalErr.message}` });
            await insertAuditLog(supabase, {
              actor_type: "SYSTEM",
              action: "AGENT_CRASH",
              payload_json: { agent: "agent-day", symbol, error: globalErr.message, stack: globalErr.stack },
            }).catch(() => {});
            rejections.push({
              symbol,
              reason: `System Error: ${globalErr.stack}`,
              layer: "System"
            });
            return;
          }
        }));
      }

        sendEvent({ type: 'complete', opportunities: results, rejections });
        return { opportunities: results, rejections };
      } catch (err: any) {
        console.error(`[Pipeline Error] ${err.message}`);
        await insertAuditLog(supabase, {
          actor_type: "SYSTEM",
          action: "AGENT_CRASH",
          payload_json: { agent: "agent-day", error: err.message, stack: err.stack },
        });
        return { error: err.message };
      }
  }

  if (isCron) {
    const data = await runPipeline(() => {});
    return new Response(JSON.stringify(data), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  }

  const body = new ReadableStream({
    async start(controller) {
      function sendEvent(data: any) {
        try { controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`)); } catch (e) {}
      }
      try {
        await runPipeline(sendEvent);
      } finally {
        controller.close();
      }
    }
  });

  return new Response(body, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive"
    },
  });
});