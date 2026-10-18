import { createClient } from "npm:@supabase/supabase-js@2.108.2";
import { isVpsRequest } from "../_shared/auth.ts";

async function computeHash(input: string) {
  const data = new TextEncoder().encode(input);
  const buf = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function insertAudit(supabase: any, entry: { action: string; entity_type?: string; entity_id?: string; actor_id?: string; payload_json?: Record<string, any> }) {
  try {
    const { data: last } = await supabase
      .from("audit_log")
      .select("hash")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    const prevHash = last?.hash ?? "";
    const hash = await computeHash(prevHash + JSON.stringify(entry));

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
    if (entry.actor_id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(entry.actor_id)) {
      record.actor_id = entry.actor_id;
    }

    await supabase.from("audit_log").insert(record);
  } catch (err) {
    console.error("[VPS Poll] Failed to insert audit log:", err);
  }
}

Deno.serve(async (req) => {
  try {
    if (!isVpsRequest(req)) {
      return new Response("Unauthorized", { status: 401 });
    }
    const url = new URL(req.url);

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
    );

    // 1. Update heartbeat for all users (since it's a single-bot central architecture)
    const nowIso = new Date().toISOString();
    await supabase.from("user_risk_settings").update({ vps_last_heartbeat: nowIso }).neq("user_id", "00000000-0000-0000-0000-000000000000");

    // 1b. Ground-Truth Master Broker Balance Auto-Sync (Deposits, Withdrawals, Realized PnL)
    const rawBalance = url.searchParams.get("balance");
    const rawEquity = url.searchParams.get("equity");
    const rawFreeMargin = url.searchParams.get("free_margin");

    if (rawBalance && !isNaN(Number(rawBalance)) && Number(rawBalance) > 0) {
      const reportedBalance = Number(Number(rawBalance).toFixed(2));
      const reportedEquity = rawEquity && !isNaN(Number(rawEquity)) ? Number(Number(rawEquity).toFixed(2)) : reportedBalance;
      const reportedFreeMargin = rawFreeMargin && !isNaN(Number(rawFreeMargin)) ? Number(Number(rawFreeMargin).toFixed(2)) : reportedBalance;

      const { data: masterAccounts } = await supabase
        .from("user_risk_settings")
        .select("id, user_id, portfolio_capital, daily_starting_equity, high_water_mark_equity")
        .eq("is_master_account", true);

      if (masterAccounts && masterAccounts.length > 0) {
        for (const master of masterAccounts) {
          const prevCapital = Number(master.portfolio_capital || 0);
          const capitalDelta = reportedBalance - prevCapital;

          // Reconcile if difference is at least 1 cent
          if (Math.abs(capitalDelta) >= 0.01) {
            const currentDailyStart = Number(master.daily_starting_equity || prevCapital);
            const currentHwm = Number(master.high_water_mark_equity || prevCapital);

            // Step up daily_starting_equity on deposits to prevent false daily drawdown alarms
            const updatedDailyStart = reportedBalance > currentDailyStart ? reportedBalance : currentDailyStart;
            const updatedHwm = Math.max(currentHwm, reportedBalance);

            await supabase
              .from("user_risk_settings")
              .update({
                portfolio_capital: reportedBalance,
                daily_starting_equity: updatedDailyStart,
                high_water_mark_equity: updatedHwm,
                updated_at: nowIso,
              })
              .eq("id", master.id);

            if (Math.abs(capitalDelta) >= 1.00) {
              await insertAudit(supabase, {
                action: "BROKER_BALANCE_AUTO_SYNC",
                entity_type: "user_risk_settings",
                entity_id: master.id,
                actor_id: master.user_id,
                payload_json: {
                  previous_capital: prevCapital,
                  new_capital: reportedBalance,
                  delta: Number(capitalDelta.toFixed(2)),
                  equity: reportedEquity,
                  free_margin: reportedFreeMargin,
                  source: "VPS_HEARTBEAT",
                  reason: capitalDelta > 0 ? "Deposit / Realized Profit Detected" : "Withdrawal / Realized Loss Reconciled",
                },
              });
              console.log(`[VPS Poll] Auto-synced Master Account ${master.user_id.slice(0, 8)} Capital from $${prevCapital.toFixed(2)} to $${reportedBalance.toFixed(2)} (Delta: $${capitalDelta.toFixed(2)})`);
            }
          }
        }
      }

      // Update Treasury Status with live broker metrics
      const { data: currentTreasury } = await supabase
        .from("system_settings")
        .select("value")
        .eq("key", "treasury_status")
        .maybeSingle();

      // Merge live margin into the snapshot written by agent-treasury. Solvency is owned by
      // agent-treasury: never reset is_solvent here, and store an object (agent-trade reads
      // value.is_solvent; a JSON string would read as undefined and bypass the lockout).
      let previous: Record<string, unknown> = {};
      if (currentTreasury?.value) {
        try {
          previous = typeof currentTreasury.value === "string" ? JSON.parse(currentTreasury.value) : currentTreasury.value;
        } catch (_) {
          previous = {};
        }
      }

      await supabase
        .from("system_settings")
        .upsert({
          key: "treasury_status",
          value: {
            ...previous,
            free_margin: reportedFreeMargin,
            margin_updated_at: nowIso,
          },
        }, { onConflict: "key" });
    }

    // 2. Fetch HFT bias (Permanently locked to NEUTRAL to disable unmanaged HFT_NATIVE blind scalps)
    const currentBias = "NEUTRAL";

    // 3. Fetch pending and open trades for the VPS
    const { data: activeTrades, error: fetchError } = await supabase
      .from("user_trades")
      .select(`
        id, symbol, side, volume, trade_type, status, meta_api_order_id, opportunity_id, open_price,
        trade_opportunities (
          entry_plan_json,
          stop_plan_json,
          take_profit_json
        )
      `)
      .in("status", ["VPS_PENDING", "OPEN", "VPS_CLOSE"]);

    if (fetchError) throw fetchError;

    if (!activeTrades || activeTrades.length === 0) {
      return new Response("NO_TRADES\nBIAS:" + currentBias, { headers: { "Content-Type": "text/plain" } });
    }

    let csvResponse = "BIAS:" + currentBias + "\n";
    for (const trade of activeTrades) {
      // Atomically claim pending trades before handing them to the EA, so two overlapping
      // polls can never both return EXECUTE for the same trade.
      if (trade.status === "VPS_PENDING") {
        const { data: claimed, error: claimError } = await supabase
          .from("user_trades")
          .update({ status: "VPS_PROCESSING" })
          .eq("id", trade.id)
          .eq("status", "VPS_PENDING")
          .select("id");
        if (claimError || !claimed || claimed.length === 0) continue;
      }

      // Many-to-one embed: PostgREST returns an object, though supabase-js types it as an array.
      const opp = trade.trade_opportunities as any;
      
      const oppEntry = opp?.entry_plan_json?.price || opp?.entry_plan_json?.entry_price || opp?.entry_plan_json?.limit_price || 0;
      const actualOpen = Number(trade.open_price) || 0;
      const entryPrice = actualOpen > 0 ? actualOpen : oppEntry;
      const stopLossRaw = opp?.stop_plan_json?.stop || 0;
      const tpRaw = opp?.take_profit_json?.tp || 0;
      const tp1Raw = opp?.take_profit_json?.tp1;
      const tp2Raw = opp?.take_profit_json?.tp2;
      const tp3Raw = opp?.take_profit_json?.tp3;
      const riskDistance = (entryPrice > 0 && stopLossRaw > 0) ? Math.abs(entryPrice - stopLossRaw) : 0;
      
      let targetTP = tpRaw;
      const isLong = trade.side === "LONG" || trade.side === "BUY";
      if (trade.trade_type === "QUICK_EXIT") {
         targetTP = tp1Raw;
         if (!targetTP || (isLong ? targetTP <= entryPrice : targetTP >= entryPrice)) {
           targetTP = isLong ? Number((entryPrice + riskDistance * 1.0).toFixed(5)) : Number((entryPrice - riskDistance * 1.0).toFixed(5));
         }
      } else if (trade.trade_type === "SWING") {
         targetTP = tp2Raw || tpRaw;
         if (!targetTP || (isLong ? targetTP <= entryPrice : targetTP >= entryPrice)) {
           targetTP = isLong ? Number((entryPrice + riskDistance * 2.0).toFixed(5)) : Number((entryPrice - riskDistance * 2.0).toFixed(5));
         }
      } else if (trade.trade_type === "RUNNER") {
         targetTP = tp3Raw;
         const swingTp = tp2Raw || (isLong ? entryPrice + riskDistance * 2.0 : entryPrice - riskDistance * 2.0);
         if (!targetTP || (isLong ? targetTP <= swingTp : targetTP >= swingTp)) {
           targetTP = isLong ? Number((entryPrice + (riskDistance * 3.5)).toFixed(5)) : Number((entryPrice - (riskDistance * 3.5)).toFixed(5));
         }
      }
      
      // === STRICT DIRECTION VALIDATION FOR TARGET TP (Error 10016 Prevention) ===
      if (entryPrice > 0 && riskDistance > 0) {
        const tpInvalid = isLong ? (targetTP <= entryPrice) : (targetTP >= entryPrice);
        if (tpInvalid) {
          const mult = trade.trade_type === "RUNNER" ? 3.5 : (trade.trade_type === "SWING" ? 2.0 : 1.0);
          targetTP = isLong
            ? Number((entryPrice + (riskDistance * mult)).toFixed(5))
            : Number((entryPrice - (riskDistance * mult)).toFixed(5));
        }
      }
      
      // Symbol-specific precision helper
      const getDecimals = (sym: string) => {
        if (["US30", "NAS100", "SPX500", "GER30", "BTCUSD", "ETHUSD", "XAUUSD", "XAGUSD", "UKOIL", "USOIL", "AAPL", "MSFT", "NVDA", "AMZN", "TSLA", "META", "GOOGL"].includes(sym)) return 2;
        if (sym === "JP225") return 1;
        if (sym.endsWith("JPY")) return 3;
        return 5;
      };
      const decimals = getDecimals(trade.symbol);
      
      let safeEntry = entryPrice > 0 ? Number(entryPrice.toFixed(decimals)) : 0;
      let safeSl = stopLossRaw > 0 ? Number(stopLossRaw.toFixed(decimals)) : 0;
      let safeTp = targetTP > 0 ? Number(targetTP.toFixed(decimals)) : 0;
      let safeVolume = Number(trade.volume.toFixed(2));

      // Check for Companion Quick Exit Breakeven Lock on RUNNER legs
      if (trade.trade_type === "RUNNER" && trade.status === "OPEN" && trade.opportunity_id) {
        const { data: qeLeg } = await supabase
          .from("user_trades")
          .select("status, profit_usd")
          .eq("opportunity_id", trade.opportunity_id)
          .eq("trade_type", "QUICK_EXIT")
          .maybeSingle();

        if (qeLeg?.status === "WON") {
          // Breakeven Lock: Set SL to entry price with spread/commission friction buffer
          const isLong = trade.side === "LONG" || trade.side === "BUY";
          let minBuffer = 0;
          if (trade.symbol === "BTCUSD") minBuffer = 35.0;
          else if (trade.symbol === "ETHUSD") minBuffer = 3.0;
          else if (["US30", "NAS100", "SPX500", "GER30", "JP225", "DE30", "USTEC", "US500"].includes(trade.symbol)) minBuffer = 1.00;
          else if (trade.symbol.includes("XAU") || trade.symbol.includes("XAG")) minBuffer = 0.50;
          else if (trade.symbol.includes("OIL")) minBuffer = 0.10;
          else if (decimals === 3) minBuffer = 0.020;
          else minBuffer = 0.00025;

          const buffer = Math.max(riskDistance * 0.05, minBuffer);
          const beSl = Number((isLong ? safeEntry + buffer : safeEntry - buffer).toFixed(decimals));

          const isImprovement = isLong ? beSl > safeSl : beSl < safeSl;
          if (isImprovement || safeSl === 0) {
            safeSl = beSl;
            // Also sync trade_opportunities.stop_plan_json if needed
            if (opp?.stop_plan_json && opp.stop_plan_json.stop !== safeSl) {
              await supabase
                .from("trade_opportunities")
                .update({ stop_plan_json: { ...opp.stop_plan_json, stop: safeSl } })
                .eq("id", trade.opportunity_id);
            }
          }
        }
      }

      // Validate SL and TP direction strictly (Error 10016 Prevention)
      if (safeEntry > 0) {
        const isLong = trade.side === "LONG" || trade.side === "BUY";
        const effRisk = riskDistance > 0 ? riskDistance : (safeEntry * 0.005);

        // Validate SL direction for fresh pending orders (allow trailing/profit SL for OPEN trades)
        if (trade.status === "VPS_PENDING" && safeSl > 0) {
          if (isLong && safeSl >= safeEntry) {
            safeSl = Number((safeEntry - effRisk).toFixed(decimals));
          } else if (!isLong && safeSl <= safeEntry) {
            safeSl = Number((safeEntry + effRisk).toFixed(decimals));
          }
        }

        // Validate TP direction unconditionally
        if (safeTp > 0) {
          if (isLong && safeTp <= safeEntry) {
            safeTp = Number((safeEntry + (effRisk * 1.75)).toFixed(decimals));
          } else if (!isLong && safeTp >= safeEntry) {
            safeTp = Number((safeEntry - (effRisk * 1.75)).toFixed(decimals));
          }
        }
      }

      const CANONICAL_TO_BROKER_SYMBOLS: Record<string, string> = {
        SPX500: "US500",
        NAS100: "USTEC",
        GER30: "DE30",
        GER40: "DE30",
        JP225: "JP225",
        US30: "US30",
        UKOIL: "UKOIL",
        USOIL: "USOIL",
        BTCUSD: "BTCUSD",
        ETHUSD: "ETHUSD",
        AAPL: "AAPL",
        MSFT: "MSFT",
        NVDA: "NVDA",
        AMZN: "AMZN",
        TSLA: "TSLA",
        META: "META",
        GOOGL: "GOOGL",
      };
      const brokerSymbol = CANONICAL_TO_BROKER_SYMBOLS[trade.symbol] || trade.symbol;

      const orderType = opp?.entry_plan_json?.order_type || (isLong ? "BUY MARKET" : "SELL MARKET");
      let action = "MODIFY";
      if (trade.status === "VPS_PENDING") action = "EXECUTE";
      else if (trade.status === "VPS_CLOSE") action = "CLOSE";
      const ticket = trade.meta_api_order_id || "0";

      // Format: ID,SYMBOL,SIDE,VOLUME,STOPLOSS,TAKEPROFIT,TRADE_TYPE,ENTRY_PRICE,ORDER_TYPE,ACTION,TICKET
      csvResponse += `${trade.id},${brokerSymbol},${trade.side},${safeVolume},${safeSl},${safeTp},${trade.trade_type},${safeEntry},${orderType},${action},${ticket}\n`;
          }

    return new Response(csvResponse.trim(), { headers: { "Content-Type": "text/plain" } });
  } catch (error: any) {
    console.error("Error polling VPS trades:", error);
    return new Response("ERROR:INTERNAL", { status: 500 });
  }
});
