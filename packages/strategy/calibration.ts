/**
 * Confidence calibration (docs/Gap Analysis.md, M8). Agents state a confidence of 0-100 on every
 * signal and the publish threshold is 70, but nothing checks whether a "75" wins 75% of the time.
 * This module measures that from scored signals and offers a calibrated mapping.
 *
 * Read-only reporting for now: agent-post-mortem prints the table. No signal decision uses
 * `calibratedConfidence` yet. Until at least MIN_CALIBRATION_N scored signals exist it returns the
 * raw confidence unchanged, because a handful of trades per bucket says almost nothing.
 *
 * Pure: no I/O, no dependencies (runs under Deno and Node >= 22.18).
 */

export interface CalibrationRow {
  /** Stated confidence, 0-100. */
  confidence: number;
  /** Net R after costs (null when unknown; such rows still count for the win rate). */
  r_multiple: number | null;
  won: boolean;
}

export interface CalibrationBucket {
  label: string;
  /** Inclusive lower bound and exclusive upper bound (the last bucket includes 100). */
  min: number;
  max: number;
  n: number;
  wins: number;
  /** Empirical win rate (0-1); null when the bucket is empty. */
  winRate: number | null;
  /** Mean stated confidence in the bucket, 0-100. */
  meanConfidence: number | null;
  /** Mean net R of rows with an R value. */
  meanR: number | null;
  /** Brier score of this bucket's rows (confidence/100 vs won). Lower is better. */
  brier: number | null;
  /** Shrunk win rate (0-1) used by calibratedConfidence. */
  shrunkWinRate: number | null;
}

export interface CalibrationTable {
  n: number;
  wins: number;
  winRate: number | null;
  meanR: number | null;
  /** Mean of (confidence/100 - won)^2 over all rows. 0 is perfect; 0.25 is a coin-flip forecast. */
  brier: number | null;
  /** Brier score of always forecasting the overall win rate (the no-skill reference). */
  brierReference: number | null;
  /** 1 - brier / brierReference. Above 0 means confidence carries information; below 0, it hurts. */
  brierSkill: number | null;
  /** Strength of the beta prior in pseudo-trades. */
  priorStrength: number;
  /** True when n >= minN, i.e. calibratedConfidence will remap values. */
  active: boolean;
  minN: number;
  buckets: CalibrationBucket[];
}

/** Gap Analysis threshold: calibrate only once about 100 signals are scored. */
export const MIN_CALIBRATION_N = 100;
/** Beta prior strength in pseudo-trades: a bucket needs about this many trades to pull halfway. */
export const DEFAULT_PRIOR_STRENGTH = 20;

export const DEFAULT_BUCKETS: ReadonlyArray<{ label: string; min: number; max: number }> = [
  { label: "<50", min: 0, max: 50 },
  { label: "50-69", min: 50, max: 70 },
  { label: "70-84", min: 70, max: 85 },
  { label: "85-100", min: 85, max: 100 },
];

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const clampConf = (c: number) => Math.min(100, Math.max(0, c));

function bucketIndex(conf: number, buckets: ReadonlyArray<{ min: number; max: number }>): number {
  const c = clampConf(conf);
  for (let i = 0; i < buckets.length; i++) {
    const last = i === buckets.length - 1;
    if (c >= buckets[i].min && (c < buckets[i].max || (last && c <= buckets[i].max))) return i;
  }
  return -1;
}

export interface CalibrationOptions {
  buckets?: ReadonlyArray<{ label: string; min: number; max: number }>;
  priorStrength?: number;
  minN?: number;
}

/**
 * Per-bucket win rate, mean R and Brier score, plus a shrunk win rate per bucket:
 * (wins + k*p) / (n + k), the posterior mean of a Beta(k*p, k*(1-p)) prior centred on the overall
 * win rate p. Small buckets therefore stay near the overall mean instead of jumping to 0% or 100%.
 * Rows with a non-finite confidence are ignored.
 */
export function buildCalibrationTable(rows: CalibrationRow[], opts: CalibrationOptions = {}): CalibrationTable {
  const defs = opts.buckets ?? DEFAULT_BUCKETS;
  const k = opts.priorStrength ?? DEFAULT_PRIOR_STRENGTH;
  const minN = opts.minN ?? MIN_CALIBRATION_N;
  const usable = rows.filter((r) => Number.isFinite(r.confidence));
  const n = usable.length;
  const wins = usable.filter((r) => r.won).length;
  const p = n ? wins / n : null;
  const rs = (xs: CalibrationRow[]) => xs.map((r) => r.r_multiple).filter((x): x is number => typeof x === "number" && Number.isFinite(x));
  const sq = (r: CalibrationRow) => (clampConf(r.confidence) / 100 - (r.won ? 1 : 0)) ** 2;

  const brier = n ? usable.reduce((a, r) => a + sq(r), 0) / n : null;
  const brierReference = p === null ? null : p * (1 - p);
  const brierSkill = brier === null || !brierReference ? null : 1 - brier / brierReference;

  const grouped: CalibrationRow[][] = defs.map(() => []);
  for (const r of usable) {
    const i = bucketIndex(r.confidence, defs);
    if (i >= 0) grouped[i].push(r);
  }
  const buckets: CalibrationBucket[] = defs.map((d, i) => {
    const g = grouped[i];
    const w = g.filter((r) => r.won).length;
    return {
      label: d.label,
      min: d.min,
      max: d.max,
      n: g.length,
      wins: w,
      winRate: g.length ? w / g.length : null,
      meanConfidence: mean(g.map((r) => clampConf(r.confidence))),
      meanR: mean(rs(g)),
      brier: g.length ? g.reduce((a, r) => a + sq(r), 0) / g.length : null,
      shrunkWinRate: p === null ? null : (w + k * p) / (g.length + k),
    };
  });

  return { n, wins, winRate: p, meanR: mean(rs(usable)), brier, brierReference, brierSkill, priorStrength: k, active: n >= minN, minN, buckets };
}

/**
 * Map a raw confidence to the shrunk empirical win rate of its bucket, as 0-100 (rounded).
 * Returns `raw` unchanged while the table has fewer than `minN` scored rows, or when the raw
 * value is not finite.
 */
export function calibratedConfidence(raw: number, table: CalibrationTable): number {
  if (!Number.isFinite(raw) || !table.active || table.winRate === null) return raw;
  const i = bucketIndex(raw, table.buckets);
  const b = i >= 0 ? table.buckets[i] : null;
  const rate = b?.shrunkWinRate ?? table.winRate;
  return Math.round(rate * 100);
}

/** Markdown section for reports. */
export function calibrationMarkdown(table: CalibrationTable): string {
  const pct = (x: number | null) => (x === null ? "n/a" : `${(x * 100).toFixed(0)}%`);
  const r = (x: number | null) => (x === null ? "n/a" : `${x >= 0 ? "+" : ""}${x.toFixed(2)}R`);
  const f = (x: number | null, d = 3) => (x === null ? "n/a" : x.toFixed(d));
  const lines = [
    `Scored signals: ${table.n}. Overall win rate ${pct(table.winRate)}, mean ${r(table.meanR)}.`,
    `Brier score ${f(table.brier)} vs ${f(table.brierReference)} for always guessing the average (skill ${f(table.brierSkill, 2)}; above 0 means the confidence number helps).`,
    "",
    "| Confidence | Trades | Win rate | Avg stated | Mean R | Calibrated |",
    "|---|---|---|---|---|---|",
    ...table.buckets.map((b) =>
      `| ${b.label} | ${b.n} | ${pct(b.winRate)} | ${b.meanConfidence === null ? "n/a" : b.meanConfidence.toFixed(0)} | ${r(b.meanR)} | ${pct(b.shrunkWinRate)} |`
    ),
    "",
    table.active
      ? `Calibrated values shrink each bucket toward the overall win rate (prior of ${table.priorStrength} trades). Reporting only: signal decisions still use the raw confidence.`
      : `Not enough data to calibrate yet (${table.n} of ${table.minN} scored signals). Treat these buckets as noise; signal decisions use the raw confidence.`,
  ];
  return lines.join("\n");
}
