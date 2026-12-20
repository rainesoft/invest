import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "npm:@supabase/supabase-js@2.108.2";
import { insertAuditLog } from "../../../packages/core/audit.ts";
import { fetchPaperBars } from "../../../packages/execution/index.ts";
import {
  closedBars,
  concentrationBlock,
  concentrationSymbols,
  fetchLiveSignals,
} from "../../../packages/strategy/signal-discipline.ts";
import { fetchSegmentStats, publishDecision, publishModeFrom } from "../../../packages/strategy/edge-gate.ts";
import { donchianBreakout } from "../../../packages/backtest/setups.ts";
import { safeEqual } from "../../../packages/core/auth.ts";

/**
 * Daily Donchian breakout (docs/Gap Analysis.md, Step 2 results).
 *
 * Once a day, after the daily bar closes, run the fixed rule from packages/backtest/setups.ts on
 * the closed daily bars of each symbol and store any signal in trade_opportunities
 * (source "rule-donchian", timeframe 1d). Whether it is published is decided by publishDecision in
 * packages/strategy/edge-gate.ts (RULE_TREND policy):
 * - published: status APPROVED (the published_at trigger stamps it), edge_shadow false, so it
 *   reaches the dashboard and Telegram like any published agent signal;
 * - shadow: status PENDING_APPROVAL, edge_shadow true, stored and scored only.
 * A signal that would publish is kept in shadow when another published idea is live on the same
 * symbol or on a correlated symbol in the same direction (concentrationBlock). It is still stored,
 * so the rule's live record stays complete and comparable with the backtest.
 * resolve-outcomes scores every row either way.
 *
 * One open signal per symbol, as in the backtest: a symbol with an unscored rule signal is skipped.
 */

const SOURCE = "rule-donchian";
const DAY_MS = 86_400_000;
const DEFAULT_SYMBOLS = ["XAUUSD", "XAGUSD", "BTCUSD", "ETHUSD"];
const TTL_BARS = 60;

serve(async (req) => {
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) return json({ ok: false, error: "Missing env vars" }, 500);

  const cronSecret = Deno.env.get("CRON_SECRET");
  const authorized = (await safeEqual(req.headers.get("Authorization"), `Bearer ${key}`)) ||
    Boolean(cronSecret && await safeEqual(req.headers.get("x-cron-secret"), cronSecret));
  if (!authorized) return json({ error: "Unauthorized" }, 401);

  const body = await req.json().catch(() => ({}));
  const symbols: string[] = Array.isArray(body?.symbols) && body.symbols.length > 0
    ? body.symbols.map((s: unknown) => String(s).toUpperCase()).filter((s: string) => /^[A-Z0-9._]{2,20}$/.test(s))
    : DEFAULT_SYMBOLS;

  const supabase = createClient(url, key, { db: { schema: "invest" } });
  const results: Record<string, string> = {};

  for (const symbol of symbols) {
    try {
      const all = await fetchPaperBars(symbol, "1d", 300, supabase);
      const bars = closedBars(all, DAY_MS);
      if (bars.length < 100) {
        results[symbol] = `skipped: only ${bars.length} closed daily bars`;
        continue;
      }

      // Cache the closed daily bars so resolve-outcomes can score the signal later. Existing rows
      // are kept (first-seen values), new days are added.
      const rows = bars.slice(-30).map((b) => ({
        symbol, timeframe: "1d", ts: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v, revision: 0, hash: `${b.t}_${b.o}_${b.c}`,
      }));
      const { error: cacheErr } = await supabase.from("market_data_pti")
        .upsert(rows, { onConflict: "symbol,timeframe,ts", ignoreDuplicates: true });
      if (cacheErr) console.warn(`[rule-signals] cache ${symbol}: ${cacheErr.message}`);

      const { data: open } = await supabase.from("trade_opportunities").select("id")
        .eq("source", SOURCE).eq("symbol", symbol).is("scored_at", null).limit(1);
      if (open && open.length > 0) {
        results[symbol] = "skipped: a rule signal is still open";
        continue;
      }

      const last = bars[bars.length - 1];
      // Exactly the backtested variant (docs/Gap Analysis.md, Step 2, "1d Donchian breakout": 108
      // trades, +0.57R, t 3.2 pooled): 55-day channel, 2 ATR stop, 3R target, 60-bar time limit, no
      // trend filter. Keep these in step with packages/backtest/setups.ts so the live record
      // measures the rule that was tested.
      const signal = donchianBreakout({ symbol, timeframe: "1d", index: bars.length - 1, bars }, 55, 2, 3, TTL_BARS);
      if (!signal) {
        results[symbol] = `no signal (close ${last.c} on ${last.t.slice(0, 10)})`;
        continue;
      }

      // Publication policy, then concentration: one published idea per symbol and per
      // correlated group and side, from any agent. Fails closed (shadow) if the check errors.
      // A failed read of the live record is not "no record": it keeps the signal in shadow.
      let statsError: string | null = null;
      const stats = await fetchSegmentStats(supabase, { source: SOURCE, symbol, timeframe: "1d", side: signal.side })
        .catch((e) => { statsError = (e as Error).message; return null; });
      const gate = publishDecision(
        stats,
        publishModeFrom(Deno.env.get("SIGNAL_PUBLISH_MODE")),
        { source: SOURCE, symbol, timeframe: "1d" },
      );
      const edge = statsError
        ? { ...gate, publish: false, reason: `Live record could not be read (${statsError}); kept in shadow.` }
        : gate;
      let concentration: string | null = null;
      if (edge.publish) {
        concentration = await fetchLiveSignals(supabase, concentrationSymbols(symbol))
          .then((live) => concentrationBlock({ symbol, side: signal.side }, live.filter((r) => r.edge_shadow !== true)))
          .catch((e) => `concentration check failed (${(e as Error).message})`);
      }
      const publish = edge.publish && !concentration;
      const shadowReason = concentration ? `Concentration: ${concentration}. Kept in shadow.` : edge.reason;

      const risk = Math.abs(signal.entry - signal.stop);
      const date = last.t.slice(0, 10);
      const level = signal.side === "LONG" ? "high" : "low";
      const plan = `Daily close ${signal.entry} on ${date} broke the 55-day ${level} (breakout ${signal.side}) | ` +
        `Stop ${signal.stop} (2 x ATR) | Target ${signal.takeProfit} (3 x the risk) | ` +
        `Closed after ${TTL_BARS} daily bars if neither level is hit`;
      // Tier label: telegram-broadcast sends only S/A-tier rows. A published rule signal is A-Tier
      // because it comes from a fixed rule that cleared the backtest screen for this symbol
      // (RULE_TREND_SYMBOLS); S-Tier is not used for rule signals.
      const aiSummary = publish
        ? `[A-Tier] [RULE] ${plan}. Fixed rule, no AI judgement. Trend breakouts often fail and ` +
          `this one can lose; past results don't guarantee future returns.`
        : `[RULE][SHADOW] ${plan}. Shadow only: not published or traded.`;

      const { data: row, error } = await supabase.from("trade_opportunities").insert({
        symbol,
        side: signal.side,
        timeframe: "1d",
        // APPROVED is what publishes (published_at trigger, Telegram); shadow rows wait unpublished.
        status: publish ? "APPROVED" : "PENDING_APPROVAL",
        edge_shadow: !publish,
        source: SOURCE,
        setup_type: "DONCHIAN_BREAKOUT",
        entry_plan_json: { price: signal.entry, order_type: "MARKET", max_holding_bars: TTL_BARS, signal_bar: last.t },
        stop_plan_json: { stop: signal.stop, initial: signal.stop },
        take_profit_json: { tp: signal.takeProfit, tp2: signal.takeProfit },
        ai_summary: aiSummary,
        ai_risks: publish ? "Fixed daily trend rule (rule-signals)" : shadowReason,
        risk_summary: `Risk ${risk.toFixed(4)} per unit`,
      }).select("id").single();
      if (error || !row) throw new Error(error?.message ?? "insert failed");

      await insertAuditLog(supabase, {
        actor_type: "SYSTEM",
        action: publish ? "RULE_SIGNAL_PUBLISHED" : "RULE_SIGNAL_SHADOWED",
        entity_type: "research",
        entity_id: row.id,
        payload_json: {
          symbol, side: signal.side, entry: signal.entry, stop: signal.stop, take_profit: signal.takeProfit,
          signal_bar: last.t, verdict: edge.verdict, reason: publish ? edge.reason : shadowReason,
        },
      });
      results[symbol] = `${publish ? "published" : "shadow"} ${signal.side} ${signal.entry} (id ${row.id}): ${publish ? edge.reason : shadowReason}`;
    } catch (e) {
      results[symbol] = `error: ${(e as Error).message}`;
    }
  }

  console.log(`[rule-signals] ${JSON.stringify(results)}`);
  return json({ ok: true, results });
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
