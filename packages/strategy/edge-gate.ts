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

/**
 * Reads one segment from invest.signal_segment_performance (summed over setup types).
 * Returns null when the segment has no rows yet. Throws when the read fails, so a caller can tell
 * "no record" from "could not read the record" (agent callers catch and treat both as no record,
 * which keeps them in shadow; rule-signals fails closed).
 */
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
  if (error) throw new Error(`signal_segment_performance read failed: ${error.message}`);
  if (!data || data.length === 0) return null;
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
 * Modes (SIGNAL_PUBLISH_MODE function secret):
 * - EVIDENCE (default, "evidence"): publish only what the evidence supports, per policy below.
 *   Everything else is shadow-only (stored and scored, never published, broadcast or executed).
 * - PROBATION ("probation"): the earlier policy (publish unless reliably negative). Every published
 *   signal that is not PROVEN carries an "[UNPROVEN]" label so subscribers can see it has no record.
 * - OFF ("off" or "shadow"): kill switch. Nothing publishes; every signal is shadow-only.
 *
 * Policies (chosen from the segment's source and timeframe, see publishPolicyFor):
 * - AGENT: LLM agents (agent-day 30m, agent-news fast path, agent-swing) and anything unknown.
 *   The Step 2 backtests found no edge after costs in the setups they trade, so in EVIDENCE mode a
 *   segment publishes only once its own live record passes the full go-live gate of
 *   docs/Backtesting.md (GO_LIVE_*: 100+ trades, expectancy >= 0.10R, t >= 2). There is no
 *   shorter "30 trades" shortcut.
 * - RULE_TREND: the fixed daily Donchian breakout from rule-signals (source RULE_TREND_SOURCE, 1d).
 *   On a backtest-qualified symbol (RULE_TREND_SYMBOLS, empty for now) it publishes from the first signal, and the
 *   live record switches a side off once it has RULE_LIVE_REVIEW_TRADES+ trades with negative
 *   expectancy (or is reliably negative per edgeDecision). On any other symbol it needs the full
 *   go-live gate on its own live record, like an agent.
 */
export type PublishMode = "EVIDENCE" | "PROBATION" | "OFF";

export function publishModeFrom(value: string | null | undefined): PublishMode {
  const v = String(value ?? "").trim().toLowerCase();
  if (v === "probation") return "PROBATION";
  if (v === "off" || v === "shadow") return "OFF";
  return "EVIDENCE";
}

/** Go-live gate (docs/Backtesting.md): what a segment's own record must show before it publishes. */
export const GO_LIVE_TRADES = 100;
export const GO_LIVE_EXPECTANCY_R = 0.10;
export const GO_LIVE_T = 2;

export function passesGoLiveGate(stats: SegmentStats | null | undefined): boolean {
  const n = Number(stats?.trades ?? 0);
  const e = stats?.expectancy_r == null ? null : Number(stats.expectancy_r);
  const t = stats?.t_stat == null ? null : Number(stats.t_stat);
  return n >= GO_LIVE_TRADES && e !== null && e >= GO_LIVE_EXPECTANCY_R && t !== null && t >= GO_LIVE_T;
}

/** Source written by supabase/functions/rule-signals (daily 55-bar Donchian breakout, 2 ATR, 3R). */
export const RULE_TREND_SOURCE = "rule-donchian";
export const RULE_TREND_TIMEFRAME = "1d";

/**
 * Symbols on which the daily Donchian breakout may publish before it has a live record. Reviewed
 * list; change it only with a new out-of-sample backtest.
 *
 * docs/Gap Analysis.md, Step 2 results (20 Dec 2026), last 30% of each file out of sample:
 * - XAUUSD: +1.33R per trade, t 2.9. The only market reported with expectancy >= 0.10R and t >= 2.
 *   It has fewer than 100 trades on its own (the 100-trade gate was met only pooled: 108 trades,
 *   +0.57R, t 3.2), so this is the closest any market came to the gate, not a full pass.
 * - XAGUSD, BTCUSD, ETHUSD: reported only as "positive", with no per-market t-stat, so they are
 *   not included. They keep running in shadow and can publish through the go-live gate on their
 *   own live record.
 * - US30, USOIL, UKOIL and the 21-market follow-up (FX, indices): flat to negative. Excluded.
 * The doc also warns the out-of-sample years include the gold bull run, so the live record
 * (RULE_LIVE_REVIEW_TRADES) is the real test.
 */
// Owner decision (20 Dec 2026): shadow only for now. The 21-market follow-up in docs/Gap Analysis.md
// shows the daily edge falls to +0.07R (t 0.9) and calls gold-only trend following a hypothesis picked
// after seeing the data. So no symbol publishes on the backtest alone: XAUUSD included, every rule
// segment needs its own live record to pass the full go-live gate. Add a symbol here only with fresh
// out-of-sample evidence and the owner's approval.
export const RULE_TREND_SYMBOLS: readonly string[] = [];

/** Live trades after which a negative expectancy switches a backtest-qualified rule segment off. */
export const RULE_LIVE_REVIEW_TRADES = 20;

export type PublishPolicy = "AGENT" | "RULE_TREND";

export interface PublishSegment {
  source: string;
  symbol: string;
  timeframe: string;
}

export function publishPolicyFor(seg: PublishSegment | null | undefined): PublishPolicy {
  if (!seg) return "AGENT";
  return seg.source === RULE_TREND_SOURCE && seg.timeframe.toLowerCase() === RULE_TREND_TIMEFRAME ? "RULE_TREND" : "AGENT";
}

export interface PublishDecision extends EdgeDecision {
  /** Prefix for ai_summary when a non-proven signal is published (PROBATION mode), else "". */
  label: string;
}

/**
 * Publish or shadow one signal. `segment` picks the policy; without it the AGENT policy applies,
 * so callers that do not pass it (agent-day, agent-swing, agent-news) get the strict gate.
 */
export function publishDecision(
  stats: SegmentStats | null | undefined,
  mode: PublishMode = "EVIDENCE",
  segment?: PublishSegment | null,
): PublishDecision {
  const d = edgeDecision(stats);
  const n = Number(stats?.trades ?? 0);
  const e = stats?.expectancy_r == null ? null : Number(stats.expectancy_r);
  const fmt = (x: number | null) => (x === null ? "n/a" : x.toFixed(2));
  const shadow = (reason: string): PublishDecision => ({ ...d, publish: false, label: "", reason });

  if (mode === "OFF") return shadow(`Publishing is off (SIGNAL_PUBLISH_MODE=off). ${d.reason}`);

  const policy = publishPolicyFor(segment);
  if (policy === "RULE_TREND" && RULE_TREND_SYMBOLS.includes(segment!.symbol.toUpperCase())) {
    if (d.verdict === "SHADOW") return shadow(d.reason);
    if (n >= RULE_LIVE_REVIEW_TRADES && e !== null && e < 0) {
      return shadow(
        `Live record turned this rule off: ${fmt(e)}R per trade over ${n} live trades ` +
          `(review after ${RULE_LIVE_REVIEW_TRADES}). Kept in shadow until it recovers.`,
      );
    }
    return {
      ...d,
      publish: true,
      label: "",
      reason: `Backtest-qualified daily trend rule on ${segment!.symbol.toUpperCase()}; live record ${n} trades, ${fmt(e)}R.`,
    };
  }

  if (mode === "PROBATION") return { ...d, label: d.publish && d.verdict !== "PROVEN" ? "[UNPROVEN] " : "" };

  if (passesGoLiveGate(stats)) {
    return { ...d, publish: true, label: "", reason: `Passed the go-live gate: ${d.reason}` };
  }
  return shadow(
    d.verdict === "SHADOW"
      ? d.reason
      : `Shadow until proven: ${n} scored trades in this segment, needs ${GO_LIVE_TRADES}+ with ` +
        `expectancy >= ${GO_LIVE_EXPECTANCY_R}R and t >= ${GO_LIVE_T}. ${d.reason}`,
  );
}

/**
 * Execute-only (owner's account), added 21 Dec 2026.
 *
 * EXECUTE_TIERS (function secret, e.g. "S,A"; empty or unset = off) lets a shadow signal of those
 * tiers go to agent-trade without being published. The row is stored as APPROVED with
 * edge_shadow = true: the APPROVED trigger runs agent-trade, while every customer surface, the
 * Telegram broadcast, published_at and the public track record skip edge_shadow rows. It is still
 * scored as a shadow signal, so the segment keeps building its evidence.
 *
 * The tier comes from the confidence score, as in the agents (S >= 90, A >= 80), never from text.
 * Manual runs never execute, and SIGNAL_PUBLISH_MODE=off stops this path too.
 */
export type ExecuteTier = "S" | "A";

export function executeTiersFrom(value: string | null | undefined): Set<ExecuteTier> {
  const out = new Set<ExecuteTier>();
  for (const raw of String(value ?? "").split(",")) {
    const t = raw.trim().toUpperCase().replace(/-?TIER$/, "");
    if (t === "S" || t === "A") out.add(t);
  }
  return out;
}

export function tierFromConfidence(confidence: number): "S" | "A" | "B" | "C" {
  const c = Number(confidence);
  if (!Number.isFinite(c)) return "C";
  if (c >= 90) return "S";
  if (c >= 80) return "A";
  if (c >= 70) return "B";
  return "C";
}

/**
 * A segment whose own record is reliably losing: at least LOSING_SEGMENT_MIN_TRADES filled trades,
 * expectancy below zero and t <= LOSING_SEGMENT_T. Execute-only skips such a segment (added 23 Dec
 * 2026): its S/A signals stay shadow rows, still scored, so the segment can earn its way back once
 * t rises above the line. Fewer trades are not enough to judge (4 trades at t -2.77 is mostly noise).
 */
export const LOSING_SEGMENT_MIN_TRADES = 10;
export const LOSING_SEGMENT_T = -2;

export function reliablyLosing(stats: SegmentStats | null | undefined): boolean {
  const n = Number(stats?.trades ?? 0);
  const e = stats?.expectancy_r == null ? null : Number(stats.expectancy_r);
  const t = stats?.t_stat == null ? null : Number(stats.t_stat);
  return n >= LOSING_SEGMENT_MIN_TRADES && e !== null && e < 0 && t !== null && t <= LOSING_SEGMENT_T;
}

export function executeOnly(opts: {
  shadow: boolean;
  isManual: boolean;
  confidence: number;
  tiers: Set<ExecuteTier>;
  mode: PublishMode;
  /** The segment's record. Unknown (null) does not block: a failed read must not halt trading. */
  stats?: SegmentStats | null;
}): boolean {
  if (!opts.shadow || opts.isManual || opts.mode === "OFF" || opts.tiers.size === 0) return false;
  if (reliablyLosing(opts.stats)) return false;
  const tier = tierFromConfidence(opts.confidence);
  return (tier === "S" || tier === "A") && opts.tiers.has(tier);
}
