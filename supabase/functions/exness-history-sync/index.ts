import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "npm:@supabase/supabase-js@2.108.2";
import { isVpsActive, modifyPosition, parseExecutionProvider } from "../../../packages/execution/metaapi-orders.ts";
import { withBrokerMargin } from "../../../packages/core/treasury.ts";
import { safeEqual } from "../../../packages/core/auth.ts";
import { insertSystemAuditLog, type SystemAuditEntry } from "../../../packages/core/audit.ts";
import { readBrokerList, readHistoryDeals, reconcileBroker, type BrokerReconciliation } from "../../../packages/execution/broker-reads.ts";
import { nonAgentChange, shiftBaselines, type LedgerCursor } from "../../../packages/risk/drawdown-baseline.ts";

/** system_settings key: where the drawdown ledger stopped reading broker deals. */
const LEDGER_CURSOR_KEY = "drawdown_ledger_cursor";

const baseUrl = Deno.env.get("META_API_BASE_URL") || "https://mt-client-api-v1.london.agiliumtrade.ai";

function insertAudit(supabase: any, entry: SystemAuditEntry) {
  return insertSystemAuditLog(supabase, entry, { logLabel: "[History Sync]" });
}

serve(async (req) => {
  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!supabaseUrl || !supabaseKey) {
      console.error("Missing Supabase env vars.");
      return new Response("Server Configuration Error", { status: 500 });
    }

    const authHeader = req.headers.get("Authorization");
    const cronSecretHeader = req.headers.get("x-cron-secret");
    const cronSecretEnv = Deno.env.get("CRON_SECRET");
    
    const isAuthorized = 
      (await safeEqual(authHeader, `Bearer ${supabaseKey}`)) ||
      Boolean(cronSecretHeader && cronSecretEnv && await safeEqual(cronSecretHeader, cronSecretEnv));

    if (!isAuthorized) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { "Content-Type": "application/json" } });
    }

    const supabase = createClient(supabaseUrl, supabaseKey, { db: { schema: 'invest' } });

    // PAMM Architecture: Fetch history from the Master Account
    const masterToken = Deno.env.get("META_API_TOKEN");
    const masterAccountId = Deno.env.get("META_API_ACCOUNT_ID");
    
    if (!masterToken || !masterAccountId) {
      return new Response("Missing Master META_API credentials in ENV", { status: 500 });
    }

    const nowIso = new Date().toISOString();

    // --- STEP 1: Ground-Truth Master Broker Balance & Treasury Auto-Sync ---
    try {
      const accountInfoUrl = `${baseUrl}/users/current/accounts/${masterAccountId}/account-information`;
      const accountRes = await fetch(accountInfoUrl, {
        signal: AbortSignal.timeout(20_000),
        headers: { "auth-token": masterToken },
      });

      if (accountRes.ok) {
        const accInfo = await accountRes.json();
        const reportedBalance = Number(Number(accInfo.balance || 0).toFixed(2));
        const reportedEquity = Number(Number(accInfo.equity || reportedBalance).toFixed(2));
        const reportedFreeMargin = Number(Number(accInfo.freeMargin || reportedBalance).toFixed(2));

        if (reportedBalance > 0) {
          const { data: masterAccounts } = await supabase
            .from("user_risk_settings")
            .select("id, user_id, portfolio_capital, daily_starting_equity, high_water_mark_equity, updated_at")
            .eq("is_master_account", true);

          if (masterAccounts && masterAccounts.length > 0) {
            for (const master of masterAccounts) {
              const prevCapital = Number(master.portfolio_capital || 0);
              const capitalDelta = reportedBalance - prevCapital;

              if (Math.abs(capitalDelta) >= 0.01) {
                // Capital follows the broker balance. The drawdown baselines move only with the
                // agents' results: manual trades and deposits/withdrawals shift them by the same
                // amount (packages/risk/drawdown-baseline.ts). If the deals or the agents' position
                // IDs cannot be read, nothing is changed this sweep: the next one retries, so the
                // capital never moves without its baselines.
                const cfg = { token: masterToken, accountId: masterAccountId, baseUrl };
                const { data: cursorRow, error: cursorErr } = await supabase
                  .from("system_settings").select("value").eq("key", LEDGER_CURSOR_KEY).maybeSingle();
                const stored = cursorRow?.value as LedgerCursor | undefined;
                // First pass: start from the last time this row changed, the best record of when
                // the capital was last set.
                const cursor: LedgerCursor = stored && typeof stored.time === "string"
                  ? { time: stored.time, ids: Array.isArray(stored.ids) ? stored.ids.map(String) : [] }
                  : { time: new Date(master.updated_at ?? Date.now() - 15 * 60_000).toISOString(), ids: [] };
                const [dealsRead, agentIdsRead] = await Promise.all([
                  readHistoryDeals(cfg, cursor.time, new Date(Date.now() + 60_000).toISOString()),
                  supabase.from("user_trades").select("meta_api_order_id").not("meta_api_order_id", "is", null).limit(10000),
                ]);
                if (cursorErr || !dealsRead.ok || agentIdsRead.error) {
                  const why = cursorErr?.message ?? (!dealsRead.ok ? dealsRead.reason : agentIdsRead.error?.message);
                  console.warn(`[History Sync] Balance moved by ${capitalDelta.toFixed(2)} but the drawdown ledger could not be read (${why}); capital and baselines left for the next sweep.`);
                  continue;
                }
                const agentIds = new Set<string>((agentIdsRead.data ?? []).map((r: any) => String(r.meta_api_order_id)));
                const change = nonAgentChange(dealsRead.items, agentIds, cursor);

                const currentDailyStart = Number(master.daily_starting_equity || prevCapital);
                const currentHwm = Number(master.high_water_mark_equity || prevCapital);
                const next = shiftBaselines({ dailyStart: currentDailyStart, hwm: currentHwm }, change.shift, reportedBalance);

                const { error: updErr } = await supabase
                  .from("user_risk_settings")
                  .update({
                    portfolio_capital: reportedBalance,
                    daily_starting_equity: next.dailyStart,
                    high_water_mark_equity: next.hwm,
                    updated_at: nowIso,
                  })
                  .eq("id", master.id);
                if (updErr) {
                  console.error(`[History Sync] Capital update failed: ${updErr.message}`);
                  continue;
                }
                const { error: curErr } = await supabase
                  .from("system_settings").upsert({ key: LEDGER_CURSOR_KEY, value: change.cursor });
                if (curErr) {
                  // Without the cursor the same deals would shift the baselines again: undo.
                  console.error(`[History Sync] Ledger cursor write failed (${curErr.message}); restoring the previous capital and baselines.`);
                  await supabase.from("user_risk_settings").update({
                    portfolio_capital: prevCapital,
                    daily_starting_equity: master.daily_starting_equity,
                    high_water_mark_equity: master.high_water_mark_equity,
                  }).eq("id", master.id);
                  continue;
                }

                if (Math.abs(capitalDelta) >= 1.00 || Math.abs(change.shift) >= 1.00) {
                  const parts = [
                    change.agentDeals ? `agent trades ${change.agent.toFixed(2)}` : null,
                    change.manualDeals ? `manual trades ${change.manual.toFixed(2)}` : null,
                    change.balanceDeals ? `deposits/withdrawals ${change.balanceOps.toFixed(2)}` : null,
                  ].filter(Boolean).join(", ");
                  await insertAudit(supabase, {
                    action: "BROKER_BALANCE_AUTO_SYNC",
                    entity_type: "user_risk_settings",
                    entity_id: master.id,
                    actor_id: master.user_id,
                    payload_json: {
                      previous_capital: prevCapital,
                      new_capital: reportedBalance,
                      delta: Number(capitalDelta.toFixed(2)),
                      agent_pnl: change.agent,
                      manual_pnl: change.manual,
                      balance_ops: change.balanceOps,
                      baseline_shift: change.shift,
                      previous_daily_start: currentDailyStart,
                      daily_start: next.dailyStart,
                      previous_hwm: currentHwm,
                      hwm: next.hwm,
                      equity: reportedEquity,
                      free_margin: reportedFreeMargin,
                      source: "METAAPI_POLL",
                      reason: parts ? `Balance change: ${parts}. Baselines moved by the non-agent part.` : "Balance change with no new deals",
                    },
                  });
                  console.log(`[History Sync] Master capital ${prevCapital.toFixed(2)} -> ${reportedBalance.toFixed(2)}; baselines moved by ${change.shift.toFixed(2)} (${parts || "no new deals"}).`);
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

          // Broker data reports margin only: keep agent-treasury's solvency verdict (packages/core/treasury.ts).
          await supabase
            .from("system_settings")
            .upsert({ key: "treasury_status", value: withBrokerMargin(currentTreasury?.value, reportedFreeMargin, nowIso) });
        }
      }
    } catch (accErr: any) {
      console.warn("[History Sync] MetaAPI account information fetch warning:", accErr?.message || accErr);
    }

    // --- STEP 1B: Read-only broker reconciliation (GET /positions and /orders, never a trade) ---
    // Compares what Exness holds with what user_trades tracks, every sweep, even when nothing is open.
    // A mismatch (manual trade, stray order, or a tracked trade the broker no longer holds) is written
    // to audit_log once per distinct set; the summary is in every response.
    let reconciliation: BrokerReconciliation | { skipped: string } = { skipped: "not run" };
    try {
      const cfg = { token: masterToken, accountId: masterAccountId, baseUrl };
      const [positionsRead, ordersRead] = await Promise.all([readBrokerList(cfg, "/positions"), readBrokerList(cfg, "/orders")]);
      const { data: trackedRows, error: trackedErr } = await supabase
        .from("user_trades")
        .select("meta_api_order_id")
        .in("status", ["OPEN", "PENDING", "VPS_PENDING", "VPS_PROCESSING"])
        .not("meta_api_order_id", "is", null);
      if (!positionsRead.ok || !ordersRead.ok || trackedErr) {
        // A failed read means "we do not know", never "the broker is empty".
        reconciliation = {
          skipped: [
            !positionsRead.ok ? `positions: ${positionsRead.reason}` : null,
            !ordersRead.ok ? `orders: ${ordersRead.reason}` : null,
            trackedErr ? `user_trades: ${trackedErr.message}` : null,
          ].filter(Boolean).join("; "),
        };
      } else {
        const rec = reconcileBroker(positionsRead.items, ordersRead.items, (trackedRows ?? []).map((r: any) => String(r.meta_api_order_id)));
        reconciliation = rec;
        if (!rec.in_sync) {
          const { data: lastMismatch } = await supabase
            .from("audit_log")
            .select("payload_json, created_at")
            .eq("action", "BROKER_RECONCILIATION_MISMATCH")
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle();
          const sameAsLast = lastMismatch?.payload_json?.signature === rec.signature &&
            Date.now() - Date.parse(lastMismatch.created_at) < 24 * 3_600_000;
          if (!sameAsLast) {
            console.warn(`[History Sync] Broker reconciliation mismatch: ${rec.untracked_positions.length} untracked positions, ${rec.untracked_orders.length} untracked orders, ${rec.missing_at_broker.length} tracked trades missing at the broker.`);
            await insertAudit(supabase, {
              action: "BROKER_RECONCILIATION_MISMATCH",
              entity_type: "user_trades",
              payload_json: { ...rec, checked_at: nowIso },
            });
          }
        }
      }
    } catch (recErr: any) {
      reconciliation = { skipped: recErr?.message || String(recErr) };
    }

    const report = [];

    // Setup time window (last 48 hours to ensure we catch everything)
    const startTime = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
    const endTime = new Date().toISOString();

    // Check MT5 VPS primary status (Section 1 of System Health Checklist)
    const { data: vpsRisk } = await supabase
      .from("user_risk_settings")
      .select("vps_last_heartbeat")
      .eq("is_master_account", true)
      .maybeSingle();

    const executionProvider = parseExecutionProvider(Deno.env.get("EXECUTION_PROVIDER"));
    const isVpsPrimaryActive = isVpsActive(executionProvider, vpsRisk?.vps_last_heartbeat, Date.now(), 5 * 60_000);

    // Filter trades that genuinely need historical deal reconciliation:
    // 1. Trades marked CLOSED / VPS_CLOSE with profit_usd IS NULL (awaiting final PnL)
    // 2. OR if VPS bridge is degraded/offline (>5m), all active open trades for emergency failover sync
    let targetStatuses = ["CLOSED", "VPS_CLOSE"];
    if (!isVpsPrimaryActive) {
      targetStatuses = ["OPEN", "PENDING", "VPS_CLOSE", "CLOSED"];
    }

    const { data: openTrades, error: openTradesError } = await supabase
      .from("user_trades")
      .select("id, user_id, volume, symbol, meta_api_order_id, status, trade_type, opportunity_id, risk_amount, open_price, error_message")
      .in("status", targetStatuses)
      .is("profit_usd", null)
      .not("meta_api_order_id", "is", null);

    // Auto-reconcile cancelled/unfilled orders (they will never have broker deals)
    const tradesNeedingDeals: any[] = [];
    if (openTrades && openTrades.length > 0) {
      for (const t of openTrades) {
        // With MetaApi, a limit order can fill and close between two sweeps before its open price is
        // recorded, so a missing price alone does not prove it never traded.
        const isCancelled = (executionProvider === "vps" && !t.open_price) ||
          (t.error_message && (t.error_message.includes("cancelled") || t.error_message.includes("Missed Fill") || t.error_message.includes("Duplicate Stack Liquidation")));
        if (isCancelled && (t.status === "CLOSED" || t.status === "VPS_CLOSE")) {
          await supabase.from("user_trades").update({
            status: "CLOSED",
            profit_usd: 0.0,
            closed_at: nowIso,
          }).eq("id", t.id);
        } else {
          tradesNeedingDeals.push(t);
        }
      }
    }

    if (openTradesError || tradesNeedingDeals.length === 0) {
      const msg = isVpsPrimaryActive
        ? "No closed trades awaiting reconciliation. Zero-latency MT5 VPS EA is active and handling live deal callbacks."
        : "No open trades to sync. Account balance reconciled.";
      return new Response(JSON.stringify({ status: "success", message: msg, reconciliation }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }

    console.log(`[History Sync] Found ${tradesNeedingDeals.length} trades requiring deal reconciliation. Fetching Master history...`);
    
    const historyUrl = `${baseUrl}/users/current/accounts/${masterAccountId}/history-deals/time/${startTime}/${endTime}`;
    
    let historyDeals = [];
    try {
      let historyResponse = await fetch(historyUrl, {
        signal: AbortSignal.timeout(20_000),
        headers: { "auth-token": masterToken },
      });

      // 1 retry with backoff if rate-limited or transient failure
      if (!historyResponse.ok && (historyResponse.status === 429 || historyResponse.status >= 500)) {
        console.warn(`[History Sync] MetaAPI responded with ${historyResponse.status}. Retrying in 1.5s...`);
        await new Promise((r) => setTimeout(r, 1500));
        historyResponse = await fetch(historyUrl, {
          signal: AbortSignal.timeout(20_000),
          headers: { "auth-token": masterToken },
        });
      }

      if (!historyResponse.ok) {
        const err = await historyResponse.text();
        console.warn(`[History Sync] Master failed to fetch history (${historyResponse.status}): ${err}`);
        if (historyResponse.status === 429) {
          await insertAudit(supabase, {
            action: "METAAPI_RATE_LIMITED",
            payload_json: { status: 429, error: err.slice(0, 200) }
          });
        }
        return new Response(JSON.stringify({ success: false, reason: "MetaAPI temporary unavailable", error: err }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }

      historyDeals = await historyResponse.json();
    } catch (e: any) {
      console.warn(`[History Sync] Master fetch exception: ${e?.message || e}`);
      return new Response(JSON.stringify({ success: false, reason: "MetaAPI connection error", error: e?.message || String(e) }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }

    // Filter for closing deals (where entryType is DEAL_ENTRY_OUT)
    const closingDeals = historyDeals.filter((deal: any) => deal.entryType === "DEAL_ENTRY_OUT");

    const resolvedTrades = [];

    for (const trade of tradesNeedingDeals) {
      // The positionId on the closing deal matches our meta_api_order_id (which was the original opening order id)
      const closingDeal = closingDeals.find((deal: any) => String(deal.positionId) === String(trade.meta_api_order_id));

      if (closingDeal) {
        const entryDeal = historyDeals.find((deal: any) => String(deal.positionId) === String(trade.meta_api_order_id) && deal.entryType === "DEAL_ENTRY_IN");

        const masterProfitUsd = Number(closingDeal.profit) || 0;
        const masterVolume = Number(closingDeal.volume) || 1;
        
        // Calculate proportional profit for this specific user
        const userProfitUsd = (Number(trade.volume) / masterVolume) * masterProfitUsd;

        const isWin = userProfitUsd > 0;
        const finalStatus = isWin ? "WON" : "LOST";
        
        const closePrice = closingDeal.price;
        const closedAt = closingDeal.time;

        const updateData: any = {
            status: finalStatus,
            profit_usd: userProfitUsd,
            close_price: closePrice,
            closed_at: closedAt
        };
        
        if (entryDeal && entryDeal.price) {
            updateData.open_price = entryDeal.price;
        }

        console.log(`[History Sync] Trade ${trade.meta_api_order_id} for User ${trade.user_id} resolved as ${finalStatus} with $${userProfitUsd.toFixed(2)} profit`);

        await supabase
          .from("user_trades")
          .update(updateData)
          .eq("id", trade.id);

        // Master capital and the drawdown baselines are not changed here: the balance sync at the
        // top of every sweep sets capital from the broker balance and moves the baselines (adding
        // the profit here as well counted it twice). Customer capital follows their wallet balance.

        resolvedTrades.push({ id: trade.id, finalStatus });

          // --- Breakeven Trigger ---
          // When a QUICK_EXIT leg closes in profit, automatically move the companion RUNNER
          // leg's stop loss to breakeven so it can never close at a loss.
          if (finalStatus === "WON" && trade.trade_type === "QUICK_EXIT") {
            console.log(`[History Sync] QUICK_EXIT WON for ${trade.symbol}. Triggering breakeven on companion RUNNER...`);

            const { data: runnerTrade } = await supabase
              .from("user_trades")
              .select("id, meta_api_order_id")
              .eq("user_id", trade.user_id)
              .eq("opportunity_id", trade.opportunity_id)
              .eq("trade_type", "RUNNER")
              .eq("status", "OPEN")
              .maybeSingle();

            if (runnerTrade?.meta_api_order_id) {
              try {
                // Fetch the live position to get openPrice and current takeProfit
                const posUrl = `${baseUrl}/users/current/accounts/${masterAccountId}/positions/${runnerTrade.meta_api_order_id}`;
                const posRes = await fetch(posUrl, { signal: AbortSignal.timeout(20_000), headers: { "auth-token": masterToken } });

                if (posRes.ok) {
                  const pos = await posRes.json();
                  const breakevenSL = Number(pos.openPrice);
                  const existingTP = Number(pos.takeProfit);

                  // modifyPosition refuses unless both levels are valid, so a missing
                  // take profit is never sent as null (which would remove it at the broker).
                  const res = await modifyPosition(
                    { token: masterToken, accountId: masterAccountId, baseUrl },
                    String(runnerTrade.meta_api_order_id),
                    breakevenSL,
                    existingTP,
                  );
                  if (res.ok) {
                    console.log(`[History Sync] Breakeven set on RUNNER ${runnerTrade.meta_api_order_id} at ${breakevenSL}.`);
                  } else {
                    console.error(`[History Sync] Failed to set breakeven on RUNNER: ${res.error}`);
                  }
                } else {
                  console.error(`[History Sync] Could not fetch live position for RUNNER ${runnerTrade.meta_api_order_id}`);
                }
              } catch (e) {
                console.error(`[History Sync] Breakeven trigger exception:`, e);
              }
            } else {
              console.log(`[History Sync] No open RUNNER found for opportunity ${trade.opportunity_id}. May have already closed.`);
            }
          }

          // --- OPPORTUNITY RECONCILIATION ---
          if (trade.opportunity_id) {
            const { data: siblingTrades } = await supabase
              .from("user_trades")
              .select("id, status, profit_usd, risk_amount")
              .eq("opportunity_id", trade.opportunity_id);

            if (siblingTrades && siblingTrades.length > 0) {
              const hasActiveLegs = siblingTrades.some((st: any) => ["OPEN", "PENDING", "VPS_PENDING", "VPS_PROCESSING"].includes(st.status));
              if (!hasActiveLegs) {
                const totalNetProfit = siblingTrades.reduce((acc: number, st: any) => acc + (Number(st.profit_usd) || 0), 0);
                const totalRisk = siblingTrades.reduce((acc: number, st: any) => acc + (Number(st.risk_amount) || 0), 0);
                const oppOutcome = totalNetProfit > 0 ? "WON" : (totalNetProfit < 0 ? "LOST" : "EXPIRED");
                const rMultiple = totalRisk > 0 ? Number((totalNetProfit / totalRisk).toFixed(2)) : (totalNetProfit > 0 ? 1.0 : -1.0);

                await supabase
                  .from("trade_opportunities")
                  .update({
                    status: oppOutcome,
                    r_multiple: rMultiple,
                    closed_at: closedAt || new Date().toISOString()
                  })
                  .eq("id", trade.opportunity_id)
                  .in("status", ["ACTIVE", "APPROVED", "QUEUED"]);

                console.log(`[History Sync] Reconciled parent opportunity ${trade.opportunity_id} -> ${oppOutcome} (Net: $${totalNetProfit.toFixed(2)}, R: ${rMultiple}R)`);
              }
            }
          }
        }
      }
      
      report.push({ resolved: resolvedTrades });

    return new Response(JSON.stringify({
      success: true,
      report: report,
      reconciliation,
      debug_deals: historyDeals
    }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });

  } catch (error: any) {
    console.error(`[History Sync] Exception:`, error);
    return new Response(`Server error: ${error.message}`, { status: 500 });
  }
});
