/**
 * Edge model (27 Dec 2026). Fits win probability on candidate features (candidate-features.ts)
 * from scored signals, with L2-regularised logistic regression, and turns it into expected R so
 * tiers can be set from measured results: S at >= +0.30R, A at >= +0.15R (EDGE_TIER_R).
 *
 * Honest by construction:
 *  - Inactive until MIN_EDGE_MODEL_N scored rows exist; below that `tierFromModel` returns null
 *    and nothing should use it.
 *  - Fitted on the oldest 70% of rows and judged on the newest 30% (time-ordered holdout), so the
 *    reported skill is out of sample. `useful` is true only when holdout Brier beats the base rate.
 *
 * Read-only reporting for now: agent-post-mortem prints the report. No signal decision uses it.
 * Pure: no I/O, no dependencies (runs under Deno and Node >= 22.18).
 */

import type { CandidateFeatures } from "./candidate-features.ts";

export const MIN_EDGE_MODEL_N = 200;
export const EDGE_TIER_R = { S: 0.3, A: 0.15 } as const;
const HOLDOUT_FRACTION = 0.3;

export interface ScoredCandidate {
  features: CandidateFeatures;
  won: boolean;
  /** Net R after costs; null counts toward the win rate only. */
  r: number | null;
  /** Used to order rows for the time-ordered holdout. */
  at: string;
}

/** Numeric and boolean inputs used by the model, in order. Booleans become 0/1. */
export const MODEL_INPUTS = [
  "ltf_with_trend", "ltf_chop", "htf_with_trend", "adx", "rsi_side", "atr_pct", "volume_ratio",
  "range_pos_side", "stop_atr", "rr", "sr_flip_with", "choch_with", "asian_sweep_with",
  "divergence_with", "candle_pattern", "volume_anemic",
] as const;

export interface EdgeModel {
  inputs: readonly string[];
  mean: number[];
  sd: number[];
  weights: number[];
  bias: number;
  /** Mean net R of winners and of losers in the training rows (positive and negative numbers). */
  avgWinR: number;
  avgLossR: number;
}

export interface EdgeModelReport {
  n: number;
  active: boolean;
  minN: number;
  trainN: number;
  holdoutN: number;
  baseWinRate: number | null;
  holdoutBrier: number | null;
  holdoutBrierBase: number | null;
  /** 1 - brier / base on the holdout. Above 0 means the features carry information. */
  holdoutSkill: number | null;
  useful: boolean;
  /** Holdout rows the model would tier S or A, and their realised mean R. */
  holdoutSA: { n: number; meanR: number | null };
  model: EdgeModel | null;
}

const sigmoid = (z: number) => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));

function raw(f: CandidateFeatures): Array<number | null> {
  return MODEL_INPUTS.map((k) => {
    const v = (f as any)[k];
    if (typeof v === "boolean") return v ? 1 : 0;
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  });
}

function standardise(rows: Array<Array<number | null>>) {
  const k = MODEL_INPUTS.length;
  const mean = new Array(k).fill(0);
  const sd = new Array(k).fill(1);
  for (let j = 0; j < k; j++) {
    const xs = rows.map((r) => r[j]).filter((x): x is number => x != null);
    if (!xs.length) continue;
    const m = xs.reduce((a, b) => a + b, 0) / xs.length;
    const v = xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length;
    mean[j] = m;
    sd[j] = v > 1e-12 ? Math.sqrt(v) : 1;
  }
  return { mean, sd };
}

/** Missing values sit at the training mean, i.e. 0 after standardising. */
function vector(f: CandidateFeatures, mean: number[], sd: number[]): number[] {
  return raw(f).map((x, j) => (x == null ? 0 : (x - mean[j]) / sd[j]));
}

export function fitEdgeModel(rows: ScoredCandidate[], opts: { l2?: number; iters?: number; lr?: number } = {}): EdgeModel {
  const l2 = opts.l2 ?? 1;
  const iters = opts.iters ?? 600;
  const lr = opts.lr ?? 0.1;
  const { mean, sd } = standardise(rows.map((r) => raw(r.features)));
  const X = rows.map((r) => vector(r.features, mean, sd));
  const y = rows.map((r) => (r.won ? 1 : 0));
  const k = MODEL_INPUTS.length;
  const n = rows.length || 1;
  const w = new Array(k).fill(0);
  const base = y.reduce((a: number, b: number) => a + b, 0) / n;
  let b = Math.log(Math.max(1e-6, base) / Math.max(1e-6, 1 - base));
  for (let it = 0; it < iters; it++) {
    const gw = new Array(k).fill(0);
    let gb = 0;
    for (let i = 0; i < X.length; i++) {
      const err = sigmoid(b + X[i].reduce((s, x, j) => s + x * w[j], 0)) - y[i];
      gb += err;
      for (let j = 0; j < k; j++) gw[j] += err * X[i][j];
    }
    b -= (lr * gb) / n;
    for (let j = 0; j < k; j++) w[j] -= lr * (gw[j] / n + (l2 * w[j]) / n);
  }
  const wins = rows.filter((r) => r.won && r.r != null).map((r) => r.r as number);
  const losses = rows.filter((r) => !r.won && r.r != null).map((r) => r.r as number);
  const avg = (xs: number[], d: number) => (xs.length ? xs.reduce((a, c) => a + c, 0) / xs.length : d);
  return { inputs: MODEL_INPUTS, mean, sd, weights: w, bias: b, avgWinR: avg(wins, 1.5), avgLossR: avg(losses, -1) };
}

export function predictWin(model: EdgeModel, f: CandidateFeatures): number {
  const x = vector(f, model.mean, model.sd);
  return sigmoid(model.bias + x.reduce((s, v, j) => s + v * model.weights[j], 0));
}

export function expectedR(model: EdgeModel, f: CandidateFeatures): number {
  const p = predictWin(model, f);
  return p * model.avgWinR + (1 - p) * model.avgLossR;
}

/** S, A or null (no tier). Null as well when the model is inactive or not useful. */
export function tierFromModel(report: EdgeModelReport, f: CandidateFeatures): "S" | "A" | null {
  if (!report.active || !report.useful || !report.model) return null;
  const ev = expectedR(report.model, f);
  return ev >= EDGE_TIER_R.S ? "S" : ev >= EDGE_TIER_R.A ? "A" : null;
}

export function buildEdgeModelReport(all: ScoredCandidate[], minN = MIN_EDGE_MODEL_N): EdgeModelReport {
  const rows = [...all].sort((a, b) => a.at.localeCompare(b.at));
  const n = rows.length;
  const baseWinRate = n ? rows.filter((r) => r.won).length / n : null;
  const empty: EdgeModelReport = {
    n, active: false, minN, trainN: 0, holdoutN: 0, baseWinRate, holdoutBrier: null,
    holdoutBrierBase: null, holdoutSkill: null, useful: false, holdoutSA: { n: 0, meanR: null }, model: null,
  };
  if (n < minN) return empty;

  const cut = Math.floor(n * (1 - HOLDOUT_FRACTION));
  const train = rows.slice(0, cut);
  const test = rows.slice(cut);
  const model = fitEdgeModel(train);
  const trainBase = train.filter((r) => r.won).length / train.length;
  let brier = 0, brierBase = 0;
  const sa: number[] = [];
  let saN = 0;
  for (const r of test) {
    const y = r.won ? 1 : 0;
    const p = predictWin(model, r.features);
    brier += (p - y) ** 2;
    brierBase += (trainBase - y) ** 2;
    if (p * model.avgWinR + (1 - p) * model.avgLossR >= EDGE_TIER_R.A) {
      saN++;
      if (r.r != null) sa.push(r.r);
    }
  }
  brier /= test.length;
  brierBase /= test.length;
  const skill = brierBase > 0 ? 1 - brier / brierBase : null;
  return {
    n, active: true, minN, trainN: train.length, holdoutN: test.length, baseWinRate,
    holdoutBrier: Number(brier.toFixed(4)), holdoutBrierBase: Number(brierBase.toFixed(4)),
    holdoutSkill: skill == null ? null : Number(skill.toFixed(3)),
    useful: skill != null && skill > 0,
    holdoutSA: { n: saN, meanR: sa.length ? Number((sa.reduce((a, b) => a + b, 0) / sa.length).toFixed(3)) : null },
    model,
  };
}

export function edgeModelMarkdown(r: EdgeModelReport): string {
  if (!r.active) {
    return `Edge model: inactive, ${r.n}/${r.minN} scored signals with features. Tiers still come from stated confidence.`;
  }
  const top = r.model!.inputs
    .map((k, j) => ({ k, w: r.model!.weights[j] }))
    .sort((a, b) => Math.abs(b.w) - Math.abs(a.w))
    .slice(0, 5)
    .map((x) => `${x.k} ${x.w >= 0 ? "+" : ""}${x.w.toFixed(2)}`)
    .join(", ");
  return [
    `Edge model: ${r.n} scored (train ${r.trainN}, holdout ${r.holdoutN}), base win rate ${((r.baseWinRate ?? 0) * 100).toFixed(0)}%`,
    `Holdout Brier ${r.holdoutBrier} vs base ${r.holdoutBrierBase}, skill ${r.holdoutSkill} -> ${r.useful ? "USEFUL" : "NOT useful"}`,
    `Holdout S/A picks: ${r.holdoutSA.n}, realised mean ${r.holdoutSA.meanR ?? "n/a"}R`,
    `Strongest inputs: ${top}`,
  ].join("\n");
}
