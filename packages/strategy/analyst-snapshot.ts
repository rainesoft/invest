/**
 * Market snapshot for the managed analyst (Claude Managed Agents), served by the
 * analyst-mcp edge function.
 *
 * It is built from the same pieces as agent-day and agent-swing: live MetaAPI bars
 * via fetchPaperBars, getContextSnapshot for indicators and structure, the
 * higher-timeframe trend, floor pivots from the last completed daily bar, and the
 * macro calendar and headlines. The model reads these numbers; it never fetches
 * prices itself.
 */
import { fetchPaperBars, type Bar } from "../execution/index.ts";
import { calculatePivotPoints, getContextSnapshot, type LogicContext } from "./indicators.ts";
import { fetchAllMacroEvents, fetchRealtimeNews, generateMacroContext } from "../core/news.ts";
import type { AnalystProfile } from "./analyst-gates.ts";

export const PROFILE_TIMEFRAME: Record<AnalystProfile, string> = { intraday: "30m", swing: "1D" };
/** Confirmation timeframe for the multi-timeframe trend (MTFA). */
const PROFILE_MTFA: Record<AnalystProfile, string> = { intraday: "4H", swing: "1W" };
const BAR_COUNT = 300;
const MIN_BARS = 50;

type Trend = "BULLISH" | "BEARISH" | "CHOP";

function snapshotOf(bars: Bar[], symbol: string): LogicContext {
  return getContextSnapshot(
    bars.map((b) => b.t),
    bars.map((b) => b.o),
    bars.map((b) => b.h),
    bars.map((b) => b.l),
    bars.map((b) => b.c),
    bars.map((b) => b.v ?? 0),
    symbol,
  );
}

function trendOf(s: LogicContext): Trend {
  if (s.trend_alignment.startsWith("BULLISH")) return "BULLISH";
  if (s.trend_alignment.startsWith("BEARISH")) return "BEARISH";
  return "CHOP";
}

/** The newest daily bar is usually still forming; pivots use the last completed one. */
export function lastCompletedDailyBar(bars: Bar[], now: Date = new Date()): Bar | undefined {
  if (bars.length === 0) return undefined;
  const newest = bars[bars.length - 1];
  const forming = new Date(newest.t).getTime() + 86_400_000 > now.getTime();
  return forming && bars.length > 1 ? bars[bars.length - 2] : newest;
}

export interface AnalystSnapshot {
  symbol: string;
  profile: AnalystProfile;
  timeframe: string;
  generated_at: string;
  last_bar_time: string;
  bars_used: number;
  snapshot: LogicContext;
  htf_trend: Trend;
  mtfa_trend: Trend | null;
  /** Floor pivots from the last completed daily bar. */
  daily_pivots: { pivot: number; support: number[]; resistance: number[] } | null;
  /** Calendar events and recent headlines, as text. Untrusted: it quotes outside sources. */
  macro_context: string;
}

/**
 * Throws "INSUFFICIENT_DATA" when the primary timeframe has too few bars, and
 * lets MetaAPI errors propagate so the caller can report them to the model.
 */
export async function buildAnalystSnapshot(
  supabase: any,
  symbol: string,
  profile: AnalystProfile,
  now: Date = new Date(),
): Promise<AnalystSnapshot> {
  const timeframe = PROFILE_TIMEFRAME[profile];
  const bars = await fetchPaperBars(symbol, timeframe, BAR_COUNT, supabase);
  if (bars.length < MIN_BARS) throw new Error(`INSUFFICIENT_DATA: ${bars.length} ${timeframe} bars`);
  const snapshot = snapshotOf(bars, symbol);

  // Daily bars give the HTF trend (intraday) and the pivots (both profiles).
  let daily: Bar[] = timeframe === "1D" ? bars : [];
  if (daily.length === 0) {
    daily = await fetchPaperBars(symbol, "1D", BAR_COUNT, supabase).catch(() => []);
  }
  let htf_trend: Trend = "CHOP";
  let daily_pivots: AnalystSnapshot["daily_pivots"] = null;
  if (daily.length >= MIN_BARS) {
    htf_trend = profile === "swing" ? trendOf(snapshot) : trendOf(snapshotOf(daily, symbol));
    const last = lastCompletedDailyBar(daily, now);
    if (last) daily_pivots = calculatePivotPoints(last.h, last.l, last.c);
  }

  let mtfa_trend: Trend | null = null;
  const mtfaBars = await fetchPaperBars(symbol, PROFILE_MTFA[profile], BAR_COUNT, supabase).catch(() => []);
  if (mtfaBars.length >= MIN_BARS) mtfa_trend = trendOf(snapshotOf(mtfaBars, symbol));

  const [events, headlines] = await Promise.all([
    fetchAllMacroEvents().catch(() => null),
    fetchRealtimeNews(symbol).catch(() => null),
  ]);

  return {
    symbol,
    profile,
    timeframe,
    generated_at: now.toISOString(),
    last_bar_time: bars[bars.length - 1].t,
    bars_used: bars.length,
    snapshot,
    htf_trend,
    mtfa_trend,
    daily_pivots,
    macro_context: generateMacroContext(symbol, events, headlines),
  };
}
