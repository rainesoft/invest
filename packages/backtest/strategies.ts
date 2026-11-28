/**
 * Example deterministic rules built on packages/strategy. They show the shape a rule needs
 * to have to be backtested; they are NOT recommended live strategies.
 *
 * A rule is a pure function of the bars it is shown. To test a new rule: write it here (or in
 * its own file), run it with the CLI, and only wire it into an agent once the go-live gate passes.
 */
import type { Signal, Strategy, StrategyContext } from "./types.ts";
import { atr, smaCrossSignal } from "../strategy/index.ts";

export interface AtrBracket {
  /** Stop distance in ATRs. */
  stopAtr: number;
  /** Target distance as a multiple of the stop distance (reward:risk). */
  rewardRisk: number;
  atrPeriod: number;
}

/** Market order at the next open with an ATR-based stop and a fixed reward:risk target. */
export function atrBracket(ctx: StrategyContext, side: Signal["side"], opts: AtrBracket, setup: string): Signal | null {
  const { bars } = ctx;
  const a = atr(bars.map((b) => b.h), bars.map((b) => b.l), bars.map((b) => b.c), opts.atrPeriod);
  const lastAtr = a[a.length - 1];
  if (!(lastAtr > 0)) return null;
  const close = bars[bars.length - 1].c;
  const d = opts.stopAtr * lastAtr;
  return side === "LONG"
    ? { side, entryType: "MARKET", entry: close, stop: close - d, takeProfit: close + d * opts.rewardRisk, setup }
    : { side, entryType: "MARKET", entry: close, stop: close + d, takeProfit: close - d * opts.rewardRisk, setup };
}

/** Moving-average crossover with ATR bracket. A baseline every new rule should beat. */
export function smaCrossStrategy(
  shortPeriod = 10,
  longPeriod = 50,
  bracket: AtrBracket = { stopAtr: 1.5, rewardRisk: 1.75, atrPeriod: 14 },
): Strategy {
  return (ctx) => {
    const closes = ctx.bars.map((b) => b.c);
    if (closes.length < longPeriod + 2) return null;
    const sig = smaCrossSignal(closes, shortPeriod, longPeriod);
    const last = sig[sig.length - 1];
    if (last === 1) return atrBracket(ctx, "LONG", bracket, "SMA_CROSS");
    if (last === -1) return atrBracket(ctx, "SHORT", bracket, "SMA_CROSS");
    return null;
  };
}

/**
 * Random entries with the same bracket: the null hypothesis. If a rule cannot clearly beat this
 * after costs, its "edge" is noise. Seeded so runs are reproducible.
 */
export function randomEntryStrategy(
  probability = 0.05,
  seed = 1,
  bracket: AtrBracket = { stopAtr: 1.5, rewardRisk: 1.75, atrPeriod: 14 },
): Strategy {
  let a = seed >>> 0;
  const rand = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return (ctx) => {
    if (ctx.bars.length < bracket.atrPeriod + 2 || rand() >= probability) return null;
    return atrBracket(ctx, rand() < 0.5 ? "LONG" : "SHORT", bracket, "RANDOM");
  };
}

/** Registry used by the CLI (`--strategy name`). Add new rules here. */
export const STRATEGIES: Record<string, () => Strategy> = {
  "sma-cross": () => smaCrossStrategy(),
  "random": () => randomEntryStrategy(),
};
