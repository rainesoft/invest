/**
 * Candidate features (27 Dec 2026). A small, fixed record of what the agent saw when it produced a
 * signal, saved on the trade_opportunities row as `features_json`. Once enough rows are scored,
 * `edge-model.ts` fits win probability on these features, so S/A tiers can come from measured
 * results instead of the model's stated confidence.
 *
 * Every value is side-relative where that matters ("with_trend" means the trend agrees with the
 * signal's side), so LONG and SHORT rows pool into one model. Missing inputs become null, never 0.
 *
 * Pure: no I/O, no dependencies (runs under Deno and Node >= 22.18).
 */

export const FEATURES_VERSION = 1;

export type Side = "LONG" | "SHORT";

export interface CandidateFeatures {
  v: number;
  side: Side;
  /** 30m trend agrees with the side (BULLISH_* for LONG, BEARISH_* for SHORT). */
  ltf_with_trend: boolean | null;
  /** 30m trend label is CHOP / NEUTRAL / RANGE. */
  ltf_chop: boolean | null;
  /** Higher-timeframe trend agrees with the side. */
  htf_with_trend: boolean | null;
  adx: number | null;
  /** RSI measured toward the side: RSI for LONG, 100 - RSI for SHORT. */
  rsi_side: number | null;
  /** ATR as a fraction of price. */
  atr_pct: number | null;
  volume_ratio: number | null;
  /** Price inside the recent swing range, 0 = swing low, 1 = swing high, side-relative (1 = at the far extreme in the side's direction). */
  range_pos_side: number | null;
  /** Distance from entry to stop in ATRs. */
  stop_atr: number | null;
  /** Planned reward:risk to the final target. */
  rr: number | null;
  /** Hour of the signal, UTC (0-23). */
  hour_utc: number;
  /** Day of week, UTC (0 = Sunday). */
  weekday_utc: number;
  /** Structure confirmations pointing the side's way. */
  sr_flip_with: boolean;
  choch_with: boolean;
  asian_sweep_with: boolean;
  divergence_with: boolean;
  candle_pattern: boolean;
  volume_anemic: boolean | null;
}

const num = (x: unknown): number | null => {
  const n = typeof x === "string" ? Number(x) : (x as number);
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};
const round = (x: number | null, dp = 4): number | null => (x == null ? null : Number(x.toFixed(dp)));
const label = (x: unknown): string => (typeof x === "string" ? x.toUpperCase() : "");

function agrees(trend: unknown, side: Side): boolean | null {
  const t = label(trend);
  if (!t) return null;
  return side === "LONG" ? t.startsWith("BULLISH") : t.startsWith("BEARISH");
}

/** A structure signal (sr_flip, change_of_character) agrees with the side. */
function structureWith(x: unknown, side: Side): boolean {
  const t = label((x as any)?.type ?? x);
  return side === "LONG" ? t.startsWith("BULLISH") : t.startsWith("BEARISH");
}

export function candidateFeatures(
  snapshot: Record<string, any>,
  plan: { side: Side; entry?: unknown; stop?: unknown; target?: unknown; at?: Date },
): CandidateFeatures {
  const side = plan.side;
  const price = num(snapshot.current_price);
  const atr = num(snapshot.atr_14);
  const entry = num(plan.entry) ?? price;
  const stop = num(plan.stop);
  const target = num(plan.target);
  const rsi = num(snapshot.rsi_14);
  const hi = num(snapshot.recent_swing_high);
  const lo = num(snapshot.recent_swing_low);
  const at = plan.at ?? new Date();
  const ltf = label(snapshot.trend_alignment);

  let rangePos: number | null = null;
  if (price != null && hi != null && lo != null && hi > lo) {
    const p = Math.min(1, Math.max(0, (price - lo) / (hi - lo)));
    rangePos = side === "LONG" ? p : 1 - p;
  }
  const risk = entry != null && stop != null ? Math.abs(entry - stop) : null;
  const reward = entry != null && target != null ? Math.abs(target - entry) : null;
  const sweep = label(snapshot.asian_sweep);
  const rsiDiv = label(snapshot.rsi_divergence);
  const macdDiv = label(snapshot.macd_divergence);
  const pattern = label(snapshot.candlestick_pattern);
  const vr = label(snapshot.volume_regime);

  return {
    v: FEATURES_VERSION,
    side,
    ltf_with_trend: agrees(snapshot.trend_alignment, side),
    ltf_chop: ltf ? /CHOP|NEUTRAL|RANGE/.test(ltf) : null,
    htf_with_trend: agrees(snapshot.htf_trend, side),
    adx: round(num(snapshot.adx_14), 2),
    rsi_side: rsi == null ? null : round(side === "LONG" ? rsi : 100 - rsi, 2),
    atr_pct: atr != null && price ? round(atr / price, 6) : null,
    volume_ratio: round(num(snapshot.volume_ratio), 3),
    range_pos_side: round(rangePos, 3),
    stop_atr: risk != null && atr ? round(risk / atr, 3) : null,
    rr: risk && reward != null ? round(reward / risk, 3) : null,
    hour_utc: at.getUTCHours(),
    weekday_utc: at.getUTCDay(),
    sr_flip_with: snapshot.sr_flip ? structureWith(snapshot.sr_flip, side) : false,
    choch_with: snapshot.change_of_character ? structureWith(snapshot.change_of_character, side) : false,
    // Sweeping the Asian low sets up a long; sweeping the high sets up a short.
    asian_sweep_with: side === "LONG" ? sweep === "SWEPT_LOW" : sweep === "SWEPT_HIGH",
    divergence_with: [rsiDiv, macdDiv].some((d) => (side === "LONG" ? d.startsWith("BULLISH") : d.startsWith("BEARISH"))),
    candle_pattern: Boolean(pattern) && pattern !== "NONE",
    volume_anemic: vr ? vr === "ANEMIC" : null,
  };
}
