/**
 * Compare the published single-exit score with the managed-exit score (50% at TP1, rest to
 * breakeven) on the same signals and bars, using exactly what resolve-outcomes uses
 * (scoreOpportunity and scoreManaged). Pure: the CLI (`cli.ts --replay --compare-managed`)
 * loads the rows and bars read-only.
 */
import type { Bar } from "./types.ts";
import { MANAGED_EXIT_POLICY, scoreManaged, scoreOpportunity, type ScoreInput } from "./live-scoring.ts";
import type { ExitPolicy } from "./types.ts";

export interface ExitComparisonRow {
  id?: string;
  single_r: number;
  single_exit: string;
  managed_r: number;
  managed_exit: string;
}

export interface PolicyStats {
  n: number;
  wins: number;
  winRate: number | null;
  totalR: number;
  meanR: number | null;
  /** Sample standard deviation of R. */
  sdR: number | null;
  worstR: number | null;
}

export interface ExitComparison {
  rows: ExitComparisonRow[];
  /** Signals not final yet, or never filled (no R under either policy). */
  skipped: number;
  single: PolicyStats;
  managed: PolicyStats;
  /** Trades where TP1 was banked under the managed policy. */
  tp1Hits: number;
  /** Trades that won the full target under single exit but were stopped at breakeven when managed. */
  beAfterTp1: number;
}

function stats(rs: number[]): PolicyStats {
  const n = rs.length;
  const totalR = rs.reduce((a, b) => a + b, 0);
  const meanR = n ? totalR / n : null;
  const sdR = n > 1 && meanR !== null ? Math.sqrt(rs.reduce((a, r) => a + (r - meanR) ** 2, 0) / (n - 1)) : null;
  const wins = rs.filter((r) => r > 0).length;
  return { n, wins, winRate: n ? wins / n : null, totalR, meanR, sdR, worstR: n ? Math.min(...rs) : null };
}

/** Score every row both ways. Rows must all be for the symbol and timeframe of `bars`. */
export function compareExitPolicies(
  rows: ScoreInput[],
  bars: Bar[],
  now: Date = new Date(),
  policy: ExitPolicy = MANAGED_EXIT_POLICY,
): ExitComparison {
  const out: ExitComparisonRow[] = [];
  let skipped = 0;
  for (const row of rows) {
    const s = scoreOpportunity(row, bars, now);
    const m = scoreManaged(row, bars, now, policy);
    if (!s || !m || s.r_multiple === null || m.managed_r === null) {
      skipped++;
      continue;
    }
    out.push({ id: row.id, single_r: s.r_multiple, single_exit: s.exit_reason, managed_r: m.managed_r, managed_exit: m.managed_exit_reason });
  }
  return {
    rows: out,
    skipped,
    single: stats(out.map((r) => r.single_r)),
    managed: stats(out.map((r) => r.managed_r)),
    tp1Hits: out.filter((r) => r.managed_exit.startsWith("TP1+")).length,
    beAfterTp1: out.filter((r) => r.single_exit === "TAKE_PROFIT" && r.managed_exit === "TP1+BREAKEVEN").length,
  };
}

export function comparisonMarkdown(title: string, c: ExitComparison): string {
  const f = (x: number | null, d = 2) => (x === null ? "n/a" : x.toFixed(d));
  const pct = (x: number | null) => (x === null ? "n/a" : `${(x * 100).toFixed(0)}%`);
  const line = (name: string, s: PolicyStats) =>
    `| ${name} | ${s.n} | ${pct(s.winRate)} | ${f(s.meanR, 3)} | ${f(s.totalR)} | ${f(s.sdR)} | ${f(s.worstR)} |`;
  return [
    `## ${title}`,
    "",
    "| Exit policy | Trades | Win rate | Mean R | Total R | SD R | Worst R |",
    "|---|---|---|---|---|---|---|",
    line("Single (published)", c.single),
    line("50% at TP1, rest to breakeven", c.managed),
    "",
    `TP1 banked on ${c.tp1Hits} trade(s); ${c.beAfterTp1} full-target winner(s) were stopped at breakeven instead. ${c.skipped} signal(s) skipped (not final or never filled).`,
    "Same fills, hard stops, stop-first same-bar rule and per-symbol costs as the track record. Past results do not guarantee future returns.",
  ].join("\n");
}
