/**
 * Backtest CLI (Deno).
 *
 * Test a rule before it goes live:
 *   deno run -A packages/backtest/cli.ts --strategy sma-cross --symbol XAUUSD --timeframe 30m \
 *     --spread 0.30 --slippage-bps 1 --risk 0.02
 *
 * Grade what the live agents actually sent (replay of trade_opportunities):
 *   deno run -A packages/backtest/cli.ts --replay --symbol XAUUSD --timeframe 30m --from 2026-06-01
 *
 * Compare the published single exit with 50% at TP1 + breakeven on the same published signals
 * (same scorer and per-symbol costs as resolve-outcomes; prints a table, exits 0):
 *   deno run -A packages/backtest/cli.ts --replay --compare-managed --symbol XAUUSD --timeframe 30m
 *
 * Use a CSV export instead of Supabase:   --csv data/XAUUSD_M30.csv
 * Write the full report as JSON:          --json out/report.json
 * Write the markdown summary:             --md out/report.md
 *
 * Exits with code 1 when the go-live gate fails, so it can block a deploy in CI.
 * Supabase access is read-only and needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.
 */
import { runInOutOfSample } from "./engine.ts";
import { evaluateGate, gateMarkdown } from "./gate.ts";
import type { GateCriteria } from "./gate.ts";
import { parseCsvBars } from "./data.ts";
import type { RevisionPolicy } from "./data.ts";
import { replaySignals } from "./replay.ts";
import { STRATEGIES } from "./strategies.ts";
import type { BacktestConfig, SameBarPolicy, StopMode } from "./types.ts";
import { clientFromEnv, loadBars, loadOpportunityRows, loadRecordedSignals } from "./supabase-loader.ts";
import { compareExitPolicies, comparisonMarkdown } from "./managed-compare.ts";

/** Minimal `--key value` / `--flag` parser (no dependencies). */
function parseFlags(argv: string[], booleans: string[]): Record<string, string | boolean | undefined> {
  const out: Record<string, string | boolean | undefined> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const [k, inline] = a.slice(2).split("=", 2);
    if (inline !== undefined) out[k] = inline;
    else if (booleans.includes(k) || i + 1 >= argv.length || argv[i + 1].startsWith("--")) out[k] = true;
    else out[k] = argv[++i];
  }
  return out;
}

const DEFAULTS = { timeframe: "30m", strategy: "sma-cross", split: "0.7", risk: "0.02", spread: "0", "slippage-bps": "0", periods: "252" };
const args = { ...DEFAULTS, ...parseFlags(Deno.args, ["replay", "help", "compare-managed"]) } as Record<string, string | undefined> & {
  replay?: boolean;
  "compare-managed"?: boolean;
  help?: boolean;
};

if (args.help || !args.symbol) {
  console.log(`Usage: deno run -A packages/backtest/cli.ts --symbol XAUUSD [--timeframe 30m]
  [--strategy ${Object.keys(STRATEGIES).join("|")}] | [--replay [--statuses WON,LOST,EXPIRED,APPROVED] [--compare-managed]]
  [--csv file] [--from ISO] [--to ISO] [--revision FIRST|LATEST]
  [--risk 0.02] [--spread 0.30] [--slippage-bps 1] [--stop-mode BAR_CLOSE|INTRABAR] [--same-bar WORST|BEST]
  [--split 0.7] [--periods 252|365] [--dd-limit 0.15] [--daily-limit 0.05] [--min-trades 100]
  [--json out.json] [--md out.md]`);
  Deno.exit(args.help ? 0 : 2);
}

const symbol = String(args.symbol);
const timeframe = String(args.timeframe);
const config: Partial<BacktestConfig> = {
  riskPerTrade: Number(args.risk),
  spread: Number(args.spread),
  slippageBps: Number(args["slippage-bps"]),
  stopMode: (args["stop-mode"] as StopMode) ?? "BAR_CLOSE",
  sameBarPolicy: (args["same-bar"] as SameBarPolicy) ?? "WORST",
};
const gate: Partial<GateCriteria> = {
  riskPerTrade: Number(args.risk),
  periodsPerYear: Number(args.periods),
  ...(args["dd-limit"] !== undefined ? { drawdownLimit: Number(args["dd-limit"]), maxDrawdown: Number(args["dd-limit"]) } : {}),
  ...(args["daily-limit"] !== undefined ? { dailyLossLimit: Number(args["daily-limit"]), maxDailyCVaR99: Number(args["daily-limit"]) } : {}),
  ...(args["min-trades"] !== undefined ? { minTrades: Number(args["min-trades"]) } : {}),
};

const supabase = args.csv ? null : clientFromEnv();
const bars = args.csv
  ? parseCsvBars(await Deno.readTextFile(String(args.csv))).filter((b) =>
    (!args.from || b.t >= new Date(String(args.from)).toISOString()) && (!args.to || b.t <= new Date(String(args.to)).toISOString())
  )
  : await loadBars(supabase!, symbol, timeframe, { from: args.from, to: args.to, revision: (args.revision as RevisionPolicy) ?? "FIRST" });

if (bars.length < 100) {
  console.error(`Only ${bars.length} bars for ${symbol} ${timeframe}; need at least 100.`);
  Deno.exit(2);
}

if (args.replay && args["compare-managed"]) {
  if (!supabase) throw new Error("--compare-managed reads trade_opportunities from Supabase; it cannot be combined with --csv");
  const rows = await loadOpportunityRows(supabase, symbol, timeframe, { from: args.from, to: args.to });
  const md = comparisonMarkdown(`Exit policies on ${rows.length} published ${symbol} ${timeframe} signals`, compareExitPolicies(rows, bars));
  console.log(md);
  if (args.md) await Deno.writeTextFile(String(args.md), md + "\n");
  Deno.exit(0);
}

let title: string;
let report;
if (args.replay) {
  if (!supabase) throw new Error("--replay reads trade_opportunities from Supabase; it cannot be combined with --csv");
  const statuses = args.statuses ? String(args.statuses).split(",") : undefined;
  const signals = await loadRecordedSignals(supabase, symbol, timeframe, { from: args.from, to: args.to, statuses });
  const result = replaySignals(symbol, timeframe, bars, signals, config);
  // Live signals were not designed on this data, so the whole replay counts as out-of-sample.
  report = evaluateGate(result, undefined, gate);
  title = `Replay of ${signals.length} recorded ${symbol} ${timeframe} signals`;
} else {
  const make = STRATEGIES[String(args.strategy)];
  if (!make) throw new Error(`Unknown strategy "${args.strategy}". Known: ${Object.keys(STRATEGIES).join(", ")}`);
  const { inSample, outOfSample } = runInOutOfSample({ symbol, timeframe, bars, strategy: make(), config }, Number(args.split));
  report = evaluateGate(outOfSample, inSample, gate);
  title = `${args.strategy} on ${symbol} ${timeframe} (${bars[0].t.slice(0, 10)} → ${bars[bars.length - 1].t.slice(0, 10)})`;
}

const md = gateMarkdown(title, report);
console.log(md);
if (args.md) await Deno.writeTextFile(String(args.md), md + "\n");
if (args.json) {
  const { rMultiples: _drop, ...oos } = report.outOfSample;
  await Deno.writeTextFile(String(args.json), JSON.stringify({ title, ...report, outOfSample: oos }, null, 2));
}
Deno.exit(report.pass ? 0 : 1);
