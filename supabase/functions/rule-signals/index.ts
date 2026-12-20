import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "npm:@supabase/supabase-js@2.108.2";
import { insertAuditLog } from "../../../packages/core/audit.ts";
import { fetchPaperBars } from "../../../packages/execution/index.ts";
import { closedBars } from "../../../packages/strategy/signal-discipline.ts";
import { donchianBreakout } from "../../../packages/backtest/setups.ts";
import { safeEqual } from "../../../packages/core/auth.ts";

/**
 * Shadow test of the daily Donchian breakout (docs/Gap Analysis.md, Step 2 results).
 *
 * Once a day, after the daily bar closes, run the fixed rule from packages/backtest/setups.ts on
 * the closed daily bars of each symbol and store any signal in trade_opportunities as a SHADOW row:
 * edge_shadow = true, published_at null, status PENDING_APPROVAL, source "rule-donchian". Nothing
 * is published, broadcast or traded. resolve-outcomes scores the rows like any other signal, so
 * the rule builds a live record on data the backtest never saw.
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
      const signal = donchianBreakout({ symbol, timeframe: "1d", index: bars.length - 1, bars }, 55, 2, 3, TTL_BARS);
      if (!signal) {
        results[symbol] = `no signal (close ${last.c} on ${last.t.slice(0, 10)})`;
        continue;
      }

      const risk = Math.abs(signal.entry - signal.stop);
      const { data: row, error } = await supabase.from("trade_opportunities").insert({
        symbol,
        side: signal.side,
        timeframe: "1d",
        status: "PENDING_APPROVAL",
        edge_shadow: true,
        source: SOURCE,
        setup_type: "DONCHIAN_BREAKOUT",
        entry_plan_json: { price: signal.entry, order_type: "MARKET", max_holding_bars: TTL_BARS, signal_bar: last.t },
        stop_plan_json: { stop: signal.stop, initial: signal.stop },
        take_profit_json: { tp: signal.takeProfit, tp2: signal.takeProfit },
        ai_summary: `[RULE][SHADOW] Daily 55-bar Donchian breakout ${signal.side} at the ${last.t.slice(0, 10)} close ` +
          `${signal.entry}; stop ${signal.stop} (2 ATR), target ${signal.takeProfit} (3R), closed after ${TTL_BARS} days. ` +
          `Shadow test only: not published or traded.`,
        ai_risks: "Shadow research signal (rule-signals): not published",
        risk_summary: `Risk ${risk.toFixed(4)} per unit`,
      }).select("id").single();
      if (error || !row) throw new Error(error?.message ?? "insert failed");

      await insertAuditLog(supabase, {
        actor_type: "SYSTEM",
        action: "RULE_SIGNAL_SHADOWED",
        entity_type: "research",
        entity_id: row.id,
        payload_json: { symbol, side: signal.side, entry: signal.entry, stop: signal.stop, take_profit: signal.takeProfit, signal_bar: last.t },
      });
      results[symbol] = `shadow ${signal.side} ${signal.entry} (id ${row.id})`;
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
