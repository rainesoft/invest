/**
 * Pre-AI gates shared by the analyst agents (agent-day = intraday 30m profile,
 * agent-swing = swing 1D profile).
 *
 * Before this module each agent carried its own copy of these checks and the
 * copies had drifted (different blackout symbol lists, PROCESSING trades not
 * counted as live, agent-day running its time gates only after fetching data).
 * Every gate returns a rejection or null; the caller records it.
 *
 * The time gates are pure functions of (symbol, now), so they run before any
 * market data or LLM call and are unit-tested in analyst-gates.test.ts.
 */
import { isAsianOrPacificAsset, isCrypto, isMarketOpen, isUsEquity } from "../core/market.ts";
import { activeNewsWindow, NEWS_WINDOW_MIN } from "./news-windows.ts";

export type AnalystProfile = "intraday" | "swing";

export interface GateRejection {
  /** Short gate name, stored in the rejection list. */
  layer: string;
  /** Full reason, stored in the rejection list. */
  reason: string;
  /** Shorter line for the progress stream (defaults to the reason). */
  progress?: string;
  /** When set, the caller writes an audit_log row with this action. */
  auditAction?: string;
}

/** Trade statuses that mean a position or order is live at the broker (or about to be). */
export const LIVE_TRADE_STATUSES = ["OPEN", "PENDING", "PROCESSING", "VPS_PENDING", "VPS_PROCESSING"];

/** Symbols that move together. One open position per group at a time. */
export const CORRELATION_GROUPS: string[][] = [
  ["XAUUSD", "XAGUSD"],
  ["US30", "NAS100", "SPX500", "GER30", "JP225"],
  ["EURUSD", "GBPUSD"],
  ["UKOIL", "USOIL"],
  ["AAPL", "TSLA", "NVDA", "AMZN", "MSFT", "META", "GOOGL"],
];

export function correlationGroup(symbol: string): string[] | undefined {
  return CORRELATION_GROUPS.find((g) => g.includes(symbol));
}

const EQUITY_INDICES = ["US30", "NAS100", "SPX500", "GER30"];
const OIL = ["UKOIL", "USOIL"];
// Symbols halted around high-impact USD events (and crypto around the US cash open).
// Forex pairs are halted around high-impact events for either currency (eventCountriesFor).
export { MACRO_BLACKOUT_SYMBOLS } from "./news-windows.ts";

const minutesOfDay = (d: Date) => d.getUTCHours() * 60 + d.getUTCMinutes();
const hhmm = (d: Date) =>
  `${d.getUTCHours().toString().padStart(2, "0")}:${d.getUTCMinutes().toString().padStart(2, "0")}`;
/** 21:00-22:15 UTC: daily broker rollover, spreads widen and some markets close. */
const inRollover = (d: Date) => minutesOfDay(d) >= 1260 && minutesOfDay(d) <= 1335;

/**
 * Time and session gates. Pure: depends only on the symbol and the clock.
 * Manual runs skip the liquidity gates but not hard market closures.
 */
export function timeGate(
  profile: AnalystProfile,
  symbol: string,
  isManual: boolean,
  now: Date = new Date(),
): GateRejection | null {
  const hour = now.getUTCHours();
  const day = now.getUTCDay(); // 0 = Sunday

  if (!isManual && !isMarketOpen(symbol, now)) {
    return { layer: "Market Hours", reason: "Market is currently closed", progress: `[Market Hours] Skipping ${symbol}: Market is closed.` };
  }

  if (profile === "swing") {
    if (!isManual && !isCrypto(symbol)) {
      const isLateThursday = day === 4 && hour >= 16;
      if (isLateThursday || day === 5) {
        const timeDesc = day === 5 ? `Friday (${hhmm(now)} UTC)` : `Late Thursday (${hhmm(now)} UTC)`;
        return {
          layer: "Late-Week Swing Gate",
          reason: `Late-Week Swing Freeze: Non-crypto swing trades (1D timeframe) require 3-10 days runway. ${timeDesc} is too close to Friday 20:30 UTC weekend-defense de-risking window. Exempt: 24/7 Crypto.`,
          progress: `[Late-Week Swing Gate] Skipping ${symbol}: ${timeDesc} too close to weekend defense.`,
          auditAction: "REJECTED_BY_WEEKEND_PROXIMITY_GATE",
        };
      }
      if (inRollover(now)) {
        return {
          layer: "Spread Gate",
          reason: "Rollover Spread Gate: Daily interbank rollover window active (21:00-22:15 UTC). Elevated broker spread exceeds execution tolerance. LLM evaluation skipped. Exempt: 24/7 Crypto.",
          progress: `[Spread Gate] Skipping ${symbol}: Daily rollover spread expansion window.`,
          auditAction: "REJECTED_BY_ROLLOVER_SPREAD_GATE",
        };
      }
    }
    return null;
  }

  // ── intraday (30m) ──
  if (!isManual && EQUITY_INDICES.includes(symbol) && (hour >= 22 || hour < 6)) {
    return {
      layer: "Session Gate",
      reason: `Outside active index liquidity hours (06:00-22:00 UTC, current: ${hour}:00 UTC).`,
      progress: `[Session Gate] Skipping ${symbol}: Off-hours low liquidity.`,
    };
  }
  if (!isManual && isCrypto(symbol)) {
    // Saturday is open (a 2-hourly check watches BTC/ETH); the Friday-night
    // handover and Sunday before the 18:00 UTC re-open stay blocked.
    const isWeekendWindow = (day === 5 && hour >= 21) || (day === 0 && hour < 18);
    if (isWeekendWindow) {
      return {
        layer: "Weekend Crypto Gate",
        reason: "Skipped: Weekend Crypto Liquidity Gate (Friday 21:00-24:00 UTC and Sunday before 18:00 UTC). Intraday 30m crypto setups are blocked in these thin windows due to low liquidity, retail chop, and widened market-maker spreads.",
        progress: `[${symbol}] Weekend crypto liquidity drought. Skipped LLM.`,
        auditAction: "REJECTED_BY_WEEKEND_CRYPTO_GATE",
      };
    }
  }
  if (!isManual && !isCrypto(symbol) && !isUsEquity(symbol)) {
    const m = minutesOfDay(now);
    if (m >= 1110 && m <= 1320) {
      return {
        layer: "Session Cutoff",
        reason: "Skipped: Late-Session Liquidity Cutoff (18:30-22:00 UTC). Interbank depth-of-book thins ahead of daily settlement rollover. Intraday 30m entries halted to protect expectancy.",
      };
    }
  }
  if (!isManual && !isAsianOrPacificAsset(symbol) && (hour >= 22 || hour < 6)) {
    return {
      layer: "Session Gate",
      reason: `Skipped: Asian Session Kill Zone (${hour}:00 UTC). Non-Asian FX pairs lack institutional liquidity during Tokyo hours. Pre-AI filter skipped LLM evaluation.`,
      progress: `[${symbol}] Asian session low-liquidity window. Skipped LLM.`,
      auditAction: "REJECTED_BY_SESSION_GATE",
    };
  }
  // Oil is closed at the broker during rollover, so this applies to manual runs too.
  if (OIL.includes(symbol) && inRollover(now)) {
    return {
      layer: "Session Filter",
      reason: "Skipped: Commodity daily rollover maintenance window (21:00-22:15 UTC). Broker returns Error 10018 (Market Closed).",
    };
  }
  return null;
}

/**
 * Halt new entries within ±30 min of a high-impact USD event (macro-sensitive symbols),
 * of a high-impact event for either currency (forex pairs)
 * and, for crypto, within ±30 min of the US cash open.
 */
export function macroBlackoutGate(
  symbol: string,
  events: any[] | null | undefined,
  now: Date = new Date(),
): GateRejection | null {
  const w = activeNewsWindow(symbol, now, events);
  if (!w) return null;
  const what = w.label === "US cash open" ? "the US cash open" : `a High-Impact news event (${w.label})`;
  return {
    layer: "Layer 0",
    reason: `Macro Blackout Window: Halting origination within ±${NEWS_WINDOW_MIN}m of ${what}`,
    progress: `[Layer 0] Macro Blackout Window Active: Halting ${symbol} within ±${NEWS_WINDOW_MIN}m of ${what}.`,
  };
}

/**
 * One live position per symbol, and none while a correlated peer is live.
 * Manual runs are analysis only and skip this gate.
 */
export async function exposureGate(
  supabase: any,
  symbol: string,
  isManual: boolean,
): Promise<GateRejection | null> {
  if (isManual) return null;
  const { data: own } = await supabase
    .from("user_trades")
    .select("id")
    .eq("symbol", symbol)
    .in("status", LIVE_TRADE_STATUSES);
  if (own && own.length > 0) {
    return {
      layer: "Exposure Guard",
      reason: `Active position already open (${own.length} legs)`,
      progress: `[Exposure Guard] Skipping ${symbol}: Active position already open.`,
    };
  }
  const group = correlationGroup(symbol);
  if (!group) return null;
  const { data: peers } = await supabase
    .from("user_trades")
    .select("side, symbol")
    .in("symbol", group.filter((s) => s !== symbol))
    .in("status", LIVE_TRADE_STATUSES);
  if (peers && peers.length > 0) {
    const openSyms = peers.map((t: any) => `${t.symbol} (${t.side})`).join(", ");
    return {
      layer: "Correlation Shield",
      reason: `Skipped: Correlated Asset Shield Active. Active position(s) open in correlated peer: ${openSyms}. Pre-AI gate blocked correlated risk stacking.`,
    };
  }
  return null;
}

/**
 * Run the gates in order (cheapest first) and return the first rejection.
 * Time gates need no I/O, so they run before the database and market-data calls.
 */
export async function runPreAiGates(opts: {
  profile: AnalystProfile;
  symbol: string;
  isManual: boolean;
  supabase: any;
  events?: any[] | null;
  now?: Date;
}): Promise<GateRejection | null> {
  const now = opts.now ?? new Date();
  return timeGate(opts.profile, opts.symbol, opts.isManual, now)
    ?? (await exposureGate(opts.supabase, opts.symbol, opts.isManual))
    ?? macroBlackoutGate(opts.symbol, opts.events, now);
}
