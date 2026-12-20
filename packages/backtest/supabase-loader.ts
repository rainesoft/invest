/**
 * Load history from Supabase for backtests. Deno only (npm: specifier).
 * Read-only: selects from market_data_pti and trade_opportunities, never writes.
 */
import { createClient } from "npm:@supabase/supabase-js@2.108.2";
import type { SupabaseClient } from "npm:@supabase/supabase-js@2.108.2";
import type { Bar } from "./types.ts";
import { barsFromPtiRows } from "./data.ts";
import type { PtiRow, RevisionPolicy } from "./data.ts";
import { fromOpportunityRow } from "./replay.ts";
import type { OpportunityRow, RecordedSignal } from "./replay.ts";
import type { ScoreInput } from "./live-scoring.ts";

export function clientFromEnv(): SupabaseClient {
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) throw new Error("Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (read-only use).");
  return createClient(url, key, { auth: { persistSession: false }, db: { schema: "invest" } });
}

const PAGE = 1000;

export async function loadBars(
  supabase: SupabaseClient,
  symbol: string,
  timeframe: string,
  opts: { from?: string; to?: string; revision?: RevisionPolicy } = {},
): Promise<Bar[]> {
  const rows: PtiRow[] = [];
  for (let page = 0;; page++) {
    let q = supabase
      .from("market_data_pti")
      .select("ts, o, h, l, c, v, revision")
      .eq("symbol", symbol)
      .eq("timeframe", timeframe.toLowerCase())
      .order("ts", { ascending: true })
      .order("revision", { ascending: true })
      .range(page * PAGE, page * PAGE + PAGE - 1);
    if (opts.from) q = q.gte("ts", opts.from);
    if (opts.to) q = q.lte("ts", opts.to);
    const { data, error } = await q;
    if (error) throw new Error(`market_data_pti: ${error.message}`);
    rows.push(...((data ?? []) as PtiRow[]));
    if (!data || data.length < PAGE) break;
  }
  return barsFromPtiRows(rows, opts.revision ?? "FIRST");
}

/** Recorded agent signals for one symbol/timeframe, for replay. */
export async function loadRecordedSignals(
  supabase: SupabaseClient,
  symbol: string,
  timeframe: string,
  opts: { from?: string; to?: string; statuses?: string[]; ttlBars?: number } = {},
): Promise<RecordedSignal[]> {
  const out: RecordedSignal[] = [];
  for (let page = 0;; page++) {
    let q = supabase
      .from("trade_opportunities")
      .select("id, side, created_at, entry_plan_json, stop_plan_json, take_profit_json, confidence, status")
      .eq("symbol", symbol)
      .eq("timeframe", timeframe)
      .order("created_at", { ascending: true })
      .range(page * PAGE, page * PAGE + PAGE - 1);
    if (opts.statuses?.length) q = q.in("status", opts.statuses);
    if (opts.from) q = q.gte("created_at", opts.from);
    if (opts.to) q = q.lte("created_at", opts.to);
    const { data, error } = await q;
    if (error) throw new Error(`trade_opportunities: ${error.message}`);
    for (const row of (data ?? []) as OpportunityRow[]) {
      const s = fromOpportunityRow(row, opts.ttlBars);
      if (s) out.push(s);
    }
    if (!data || data.length < PAGE) break;
  }
  return out;
}

/**
 * Published (or edge-shadow) trade_opportunities rows for one symbol/timeframe, as resolve-outcomes
 * selects them, for comparing exit policies with live-scoring.ts. Read-only.
 */
export async function loadOpportunityRows(
  supabase: SupabaseClient,
  symbol: string,
  timeframe: string,
  opts: { from?: string; to?: string } = {},
): Promise<ScoreInput[]> {
  const out: ScoreInput[] = [];
  for (let page = 0;; page++) {
    let q = supabase
      .from("trade_opportunities")
      .select("id, symbol, side, timeframe, created_at, entry_plan_json, stop_plan_json, take_profit_json, confidence")
      .eq("symbol", symbol)
      .eq("timeframe", timeframe)
      .or("published_at.not.is.null,edge_shadow.eq.true")
      .order("created_at", { ascending: true })
      .range(page * PAGE, page * PAGE + PAGE - 1);
    if (opts.from) q = q.gte("created_at", opts.from);
    if (opts.to) q = q.lte("created_at", opts.to);
    const { data, error } = await q;
    if (error) throw new Error(`trade_opportunities: ${error.message}`);
    out.push(...((data ?? []) as ScoreInput[]));
    if (!data || data.length < PAGE) break;
  }
  return out;
}
