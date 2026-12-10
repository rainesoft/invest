/**
 * Adapter that lets a rule use the SAME market snapshot the live agents use
 * (`getContextSnapshot` from packages/strategy/indicators.ts: pivots, FVGs, order blocks, VWAP,
 * volume profile, liquidity sweeps, MACD/RSI divergences, ...).
 *
 * Deno only: indicators.ts imports `npm:technicalindicators`. Run with `deno test` / the CLI.
 *
 * The snapshot is rebuilt at every bar from the bars up to that close only, so a rule written
 * against it is evaluated without look-ahead. Set config.lookback to 300 to match agent-day.
 */
import { getContextSnapshot } from "../strategy/indicators.ts";
import type { LogicContext } from "../strategy/indicators.ts";
import type { Signal, Strategy, StrategyContext } from "./types.ts";

export type SnapshotRule = (snapshot: LogicContext, ctx: StrategyContext) => Signal | null;

export function snapshotStrategy(rule: SnapshotRule): Strategy {
  return (ctx) => {
    const b = ctx.bars;
    const snapshot = getContextSnapshot(
      b.map((x) => x.t),
      b.map((x) => x.o),
      b.map((x) => x.h),
      b.map((x) => x.l),
      b.map((x) => x.c),
      b.map((x) => x.v),
      ctx.symbol,
    );
    return rule(snapshot, ctx);
  };
}
