/**
 * Walk-forward backtest engine.
 *
 * At the close of every bar the strategy sees only bars up to that close and may return one
 * trade plan. The plan can fill from the NEXT bar. One position per run (per symbol); new
 * signals are ignored while a plan is pending or a trade is open.
 *
 * The fill and exit rules mirror supabase/functions/resolve-outcomes so backtests and live
 * grading agree, with two deliberate, configurable differences that remove optimism:
 * - when a bar touches both the target and an intrabar stop level, the stop wins (sameBarPolicy WORST);
 * - a trade still open at its TTL is closed at the next open and marked to market, instead of
 *   being counted as 0R.
 */
import type { BacktestConfig, BacktestResult, Bar, EquityPoint, Signal, Strategy, TradeRecord } from "./types.ts";
import { DEFAULT_CONFIG } from "./types.ts";

export interface RunOptions {
  symbol: string;
  timeframe: string;
  bars: Bar[];
  strategy: Strategy;
  config?: Partial<BacktestConfig>;
}

interface Pending {
  index: number;
  signal: Signal;
  ttl: number;
}

interface Open extends Pending {
  fillIndex: number;
  fillPrice: number;
  risk: number;
}

type ExitReason = NonNullable<TradeRecord["exitReason"]>;

export function validateSignal(signal: Signal, referencePrice: number): string | null {
  const { side, entryType, stop, takeProfit } = signal;
  const entry = entryType === "MARKET" ? referencePrice : signal.entry;
  if (![entry, stop, takeProfit].every((x) => Number.isFinite(x) && x > 0)) return "non-numeric or non-positive price";
  if (side === "LONG" && !(stop < entry && entry < takeProfit)) return "LONG needs stop < entry < takeProfit";
  if (side === "SHORT" && !(takeProfit < entry && entry < stop)) return "SHORT needs takeProfit < entry < stop";
  if (entryType === "LIMIT" && side === "LONG" && signal.entry > referencePrice) return "buy limit above market";
  if (entryType === "LIMIT" && side === "SHORT" && signal.entry < referencePrice) return "sell limit below market";
  if (entryType === "STOP" && side === "LONG" && signal.entry < referencePrice) return "buy stop below market";
  if (entryType === "STOP" && side === "SHORT" && signal.entry > referencePrice) return "sell stop above market";
  return null;
}

/** Price at which a pending plan fills on `bar`, or null if it does not fill. */
function fillPrice(signal: Signal, bar: Bar): number | null {
  const { side, entryType, entry } = signal;
  if (entryType === "MARKET") return bar.o;
  if (entryType === "LIMIT") {
    if (side === "LONG") return bar.l <= entry ? Math.min(bar.o, entry) : null;
    return bar.h >= entry ? Math.max(bar.o, entry) : null;
  }
  // STOP
  if (side === "LONG") return bar.h >= entry ? Math.max(bar.o, entry) : null;
  return bar.l <= entry ? Math.min(bar.o, entry) : null;
}

/** Decide whether `bar` closes the open trade, and at what price. */
function exitOnBar(
  pos: Open,
  bar: Bar,
  isFillBar: boolean,
  cfg: BacktestConfig,
): { price: number; reason: ExitReason } | null {
  const { side, takeProfit: tp, stop } = pos.signal;
  const long = side === "LONG";
  const intraLevel = cfg.stopMode === "INTRABAR"
    ? stop
    : long
    ? stop - cfg.catastrophicMultiple * pos.risk
    : stop + cfg.catastrophicMultiple * pos.risk;
  const intraReason: ExitReason = cfg.stopMode === "INTRABAR" ? "STOP_INTRABAR" : "CATASTROPHIC";

  // A fill that happened intrabar (limit/stop order) has an unknown position within the bar.
  const intrabarFill = isFillBar && pos.signal.entryType !== "MARKET";

  if (!intrabarFill) {
    // Gaps at the open resolve first and unambiguously.
    if (long ? bar.o <= intraLevel : bar.o >= intraLevel) return { price: bar.o, reason: intraReason };
    if (long ? bar.o >= tp : bar.o <= tp) return { price: bar.o, reason: "TAKE_PROFIT" };
  }

  const intraHit = long ? bar.l <= intraLevel : bar.h >= intraLevel;
  let tpHit = long ? bar.h >= tp : bar.l <= tp;
  if (intrabarFill && cfg.sameBarPolicy === "WORST") tpHit = false; // cannot prove the target came after the fill

  if (intraHit && tpHit) {
    return cfg.sameBarPolicy === "BEST" ? { price: tp, reason: "TAKE_PROFIT" } : { price: intraLevel, reason: intraReason };
  }
  if (intraHit) return { price: intraLevel, reason: intraReason };
  if (tpHit) return { price: tp, reason: "TAKE_PROFIT" };
  if (cfg.stopMode === "BAR_CLOSE" && (long ? bar.c <= stop : bar.c >= stop)) return { price: bar.c, reason: "STOP_CLOSE" };
  return null;
}

function outcomeFor(reason: ExitReason): TradeRecord["outcome"] {
  if (reason === "TAKE_PROFIT") return "WON";
  if (reason === "TTL" || reason === "END_OF_DATA") return "EXPIRED";
  return "LOST";
}

export function runBacktest(opts: RunOptions): BacktestResult {
  const cfg: BacktestConfig = { ...DEFAULT_CONFIG, ...opts.config };
  if (!(cfg.riskPerTrade > 0 && cfg.riskPerTrade < 1)) throw new RangeError("riskPerTrade must be in (0, 1)");
  const bars = opts.bars;
  for (let i = 1; i < bars.length; i++) {
    if (Date.parse(bars[i].t) <= Date.parse(bars[i - 1].t)) {
      throw new Error(`bars must be strictly ascending by time (index ${i}: ${bars[i - 1].t} -> ${bars[i].t})`);
    }
  }

  const trades: TradeRecord[] = [];
  const equity: EquityPoint[] = [];
  let eq = cfg.startingEquity;
  if (bars.length > 0) equity.push({ t: bars[0].t, equity: eq });

  let pending: Pending | null = null;
  let open: Open | null = null;
  let barsInMarket = 0;

  const base = (p: Pending) => ({
    signalIndex: p.index,
    signalTime: bars[p.index].t,
    side: p.signal.side,
    entryType: p.signal.entryType,
    setup: p.signal.setup,
    sourceId: p.signal.sourceId,
    plannedEntry: p.signal.entry,
    stop: p.signal.stop,
    takeProfit: p.signal.takeProfit,
  });

  const noTrade = (p: Pending, outcome: "UNFILLED" | "INVALID") => {
    trades.push({ ...base(p), outcome, grossR: 0, costR: 0, netR: 0, ret: 0, equityAfter: eq, barsHeld: 0 });
  };

  const close = (pos: Open, exitIndex: number, price: number, reason: ExitReason) => {
    const long = pos.signal.side === "LONG";
    const grossR = (long ? price - pos.fillPrice : pos.fillPrice - price) / pos.risk;
    const costPrice = cfg.spread + ((pos.fillPrice + price) * cfg.slippageBps) / 10_000;
    const costR = costPrice / pos.risk;
    const netR = grossR - costR;
    const ret = netR * cfg.riskPerTrade;
    eq = Math.max(0, eq * (1 + ret));
    trades.push({
      ...base(pos),
      outcome: outcomeFor(reason),
      fillIndex: pos.fillIndex,
      fillTime: bars[pos.fillIndex].t,
      fillPrice: pos.fillPrice,
      exitIndex,
      exitTime: bars[exitIndex].t,
      exitPrice: price,
      exitReason: reason,
      grossR,
      costR,
      netR,
      ret,
      equityAfter: eq,
      barsHeld: exitIndex - pos.fillIndex + 1,
    });
    equity.push({ t: bars[exitIndex].t, equity: eq });
  };

  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];

    // 1. Pending plan: expire or fill.
    if (pending) {
      if (i - pending.index > pending.ttl) {
        noTrade(pending, "UNFILLED");
        pending = null;
      } else {
        const px = fillPrice(pending.signal, bar);
        if (px !== null) {
          const { side, stop, takeProfit } = pending.signal;
          const ok = side === "LONG" ? stop < px && px < takeProfit : takeProfit < px && px < stop;
          if (!ok) {
            // Gapped through the stop or target before filling: a broker would reject these levels.
            noTrade(pending, "INVALID");
          } else {
            open = { ...pending, fillIndex: i, fillPrice: px, risk: Math.abs(px - stop) };
          }
          pending = null;
        }
      }
    }

    // 2. Open trade: TTL, then exits.
    if (open) {
      barsInMarket++;
      const isFillBar = open.fillIndex === i;
      if (!isFillBar && i - open.index > open.ttl) {
        const pos: Open = open;
        open = null;
        close(pos, i, bar.o, "TTL");
      } else {
        const ex = exitOnBar(open, bar, isFillBar, cfg);
        if (ex) {
          const pos: Open = open;
          open = null;
          close(pos, i, ex.price, ex.reason);
        }
      }
    }

    // 3. Flat at this close: ask the strategy (never on the last bar; nothing could fill).
    if (!pending && !open && i >= cfg.warmupBars && i < bars.length - 1) {
      const from = Math.max(0, i + 1 - cfg.lookback);
      const view = Object.freeze(bars.slice(from, i + 1));
      const signal = opts.strategy({ symbol: opts.symbol, timeframe: opts.timeframe, index: i, bars: view });
      if (signal) {
        const p: Pending = { index: i, signal, ttl: signal.ttlBars ?? cfg.ttlBars };
        if (validateSignal(signal, bar.c)) noTrade(p, "INVALID");
        else pending = p;
      }
    }
  }

  const last = bars.length - 1;
  if (open) close(open, last, bars[last].c, "END_OF_DATA");
  if (pending) noTrade(pending, "UNFILLED");

  return {
    symbol: opts.symbol,
    timeframe: opts.timeframe,
    config: cfg,
    from: bars[0]?.t ?? "",
    to: bars[last]?.t ?? "",
    bars: bars.length,
    trades,
    equity,
    exposure: bars.length > 0 ? barsInMarket / bars.length : 0,
  };
}

/** Trades that actually filled (WON, LOST, EXPIRED). */
export function filledTrades(result: BacktestResult): TradeRecord[] {
  return result.trades.filter((t) => t.fillIndex !== undefined);
}

/**
 * Split bars chronologically into in-sample and out-of-sample runs. Rules should be designed and
 * tuned on the first part only; the second part is the honest test. `ratio` = in-sample share.
 */
export function runInOutOfSample(opts: RunOptions, ratio = 0.7): { inSample: BacktestResult; outOfSample: BacktestResult } {
  if (!(ratio > 0 && ratio < 1)) throw new RangeError("ratio must be in (0, 1)");
  const cut = Math.floor(opts.bars.length * ratio);
  const warmup = { ...DEFAULT_CONFIG, ...opts.config }.warmupBars;
  const inSample = runBacktest({ ...opts, bars: opts.bars.slice(0, cut) });
  // Give the out-of-sample run its warm-up history from the end of the in-sample period,
  // but only let it trade from the cut onwards.
  const oosBars = opts.bars.slice(Math.max(0, cut - warmup));
  const outOfSample = runBacktest({
    ...opts,
    bars: oosBars,
    config: { ...opts.config, warmupBars: Math.min(warmup, cut) },
  });
  return { inSample, outOfSample };
}

/** Rolling walk-forward: `folds` consecutive out-of-sample windows after an initial training span. */
export function walkForward(opts: RunOptions, folds = 4, trainRatio = 0.5): BacktestResult[] {
  const n = opts.bars.length;
  const start = Math.floor(n * trainRatio);
  const size = Math.floor((n - start) / folds);
  const warmup = { ...DEFAULT_CONFIG, ...opts.config }.warmupBars;
  const out: BacktestResult[] = [];
  for (let k = 0; k < folds && size > 0; k++) {
    const a = start + k * size;
    const b = k === folds - 1 ? n : a + size;
    out.push(runBacktest({
      ...opts,
      bars: opts.bars.slice(Math.max(0, a - warmup), b),
      config: { ...opts.config, warmupBars: Math.min(warmup, a) },
    }));
  }
  return out;
}
