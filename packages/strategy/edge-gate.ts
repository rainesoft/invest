/**
 * Edge gate: publish signals only from segments that have not demonstrably lost money.
 *
 * A segment is (source agent, symbol, timeframe, side). Its record comes from the honest
 * live scorer (packages/backtest/live-scoring.ts) via the invest.signal_segment_performance view:
 * filled trades only, R net of spread and slippage.
 *
 * - Fewer than MIN_TRADES filled trades: not enough evidence either way, so publish (PROBATION).
 * - Expectancy below zero with t-stat <= LOSS_T: the losses are unlikely to be bad luck, so
 *   keep new signals in SHADOW. Shadow signals are stored and scored but not published, so the
 *   segment can earn its way back.
 * - Expectancy >= 0 and t-stat >= PROVEN_T: PROVEN (worth highlighting and, later, sizing up).
 * - Anything else: PUBLISH.
 *
 * The thresholds are deliberately lenient on the "switch off" side (t <= -1, about one standard
 * error) because publishing a losing segment costs subscribers money, while shadowing a
 * break-even one only costs us a few signals until it recovers.
 */

export const MIN_TRADES = 30;
export const LOSS_T = -1;
export const PROVEN_T = 2;

export interface SegmentStats {
  trades: number;
  expectancy_r: number | null;
  t_stat: number | null;
}

export type EdgeVerdict = "PROBATION" | "PUBLISH" | "PROVEN" | "SHADOW";

export interface EdgeDecision {
  verdict: EdgeVerdict;
  publish: boolean;
  reason: string;
}

export function edgeDecision(stats: SegmentStats | null | undefined): EdgeDecision {
  const n = Number(stats?.trades ?? 0);
  const e = stats?.expectancy_r === null || stats?.expectancy_r === undefined ? null : Number(stats.expectancy_r);
  const t = stats?.t_stat === null || stats?.t_stat === undefined ? null : Number(stats.t_stat);
  const fmt = (x: number | null) => (x === null ? "n/a" : x.toFixed(2));

  if (n < MIN_TRADES || e === null) {
    return { verdict: "PROBATION", publish: true, reason: `Probation: ${n}/${MIN_TRADES} scored trades in this segment.` };
  }
  if (e < 0 && t !== null && t <= LOSS_T) {
    return {
      verdict: "SHADOW",
      publish: false,
      reason: `Edge gate: segment expectancy ${fmt(e)}R over ${n} trades (t ${fmt(t)}) is reliably negative after costs. Kept in shadow until it recovers.`,
    };
  }
  if (e >= 0 && t !== null && t >= PROVEN_T) {
    return { verdict: "PROVEN", publish: true, reason: `Proven edge: ${fmt(e)}R per trade over ${n} trades (t ${fmt(t)}).` };
  }
  return { verdict: "PUBLISH", publish: true, reason: `Segment expectancy ${fmt(e)}R over ${n} trades (t ${fmt(t)}).` };
}

/** Reads one segment from invest.signal_segment_performance (summed over setup types). */
export async function fetchSegmentStats(
  supabase: any,
  seg: { source: string; symbol: string; timeframe: string; side: string },
): Promise<SegmentStats | null> {
  const { data, error } = await supabase
    .from("signal_segment_performance")
    .select("trades, expectancy_r, stddev_r")
    .eq("source", seg.source)
    .eq("symbol", seg.symbol)
    .eq("timeframe", seg.timeframe.toLowerCase())
    .eq("side", seg.side);
  if (error || !data || data.length === 0) return null;
  // Pool setup types: n-weighted mean and pooled variance.
  let n = 0, sum = 0, ss = 0;
  for (const r of data) {
    const k = Number(r.trades ?? 0);
    if (k <= 0 || r.expectancy_r === null) continue;
    const m = Number(r.expectancy_r);
    const sd = Number(r.stddev_r ?? 0);
    n += k;
    sum += k * m;
    ss += (k - 1) * sd * sd + k * m * m;
  }
  if (n === 0) return { trades: 0, expectancy_r: null, t_stat: null };
  const mean = sum / n;
  const variance = n > 1 ? Math.max(0, (ss - n * mean * mean) / (n - 1)) : 0;
  const se = Math.sqrt(variance / n);
  return { trades: n, expectancy_r: mean, t_stat: se > 0 ? mean / se : null };
}

/**
 * Publication policy on top of the edge verdict (20 Dec 2026, docs/Gap Analysis.md Step 2 results).
 *
 * - EVIDENCE (default): publish only PROVEN segments. Backtests of the setups the agents trade found
 *   no edge after costs, so an untested or break-even segment is shadow-only (stored and scored,
 *   never published, broadcast or executed) until its own scored record proves it.
 * - PROBATION: the earlier policy (publish unless reliably negative). Every published signal that
 *   is not PROVEN carries an "[UNPROVEN]" label so subscribers can see it has no track record.
 *
 * Switch with the SIGNAL_PUBLISH_MODE function secret ("evidence" or "probation").
 */
export type PublishMode = "EVIDENCE" | "PROBATION";

export function publishModeFrom(value: string | null | undefined): PublishMode {
  return String(value ?? "").trim().toLowerCase() === "probation" ? "PROBATION" : "EVIDENCE";
}

export interface PublishDecision extends EdgeDecision {
  /** Prefix for ai_summary when a non-proven signal is published (PROBATION mode), else "". */
  label: string;
}

export function publishDecision(stats: SegmentStats | null | undefined, mode: PublishMode = "EVIDENCE"): PublishDecision {
  const d = edgeDecision(stats);
  if (d.verdict === "PROVEN") return { ...d, label: "" };
  if (mode === "EVIDENCE") {
    const n = Number(stats?.trades ?? 0);
    return {
      ...d,
      publish: false,
      label: "",
      reason: d.verdict === "SHADOW"
        ? d.reason
        : `Shadow until proven: ${n} scored trades in this segment, needs ${MIN_TRADES}+ with t >= ${PROVEN_T}. ${d.reason}`,
    };
  }
  return { ...d, label: d.publish ? "[UNPROVEN] " : "" };
}
