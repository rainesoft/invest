/**
 * Windows around high-impact news and the US cash open, when new entries are paused and
 * unfilled limit orders are pulled. Pure functions: no I/O.
 */
import { isCrypto } from "../core/market.ts";

/** Minutes on each side of an event or the US open. */
export const NEWS_WINDOW_MIN = 30;

/** Symbols paused around high-impact USD events. */
export const MACRO_BLACKOUT_SYMBOLS = [
  "XAUUSD", "XAGUSD", "UKOIL", "USOIL",
  "BTCUSD", "ETHUSD",
  "US30", "NAS100", "SPX500", "US500", "USTEC",
];

const FX_CURRENCIES = new Set(["USD", "EUR", "GBP", "JPY", "CHF", "AUD", "CAD", "NZD"]);

/** The two currencies of a forex pair (EURUSD -> EUR, USD), or null for anything else. */
export function fxCurrencies(symbol: string): [string, string] | null {
  if (!/^[A-Z]{6}$/.test(symbol)) return null;
  const base = symbol.slice(0, 3), quote = symbol.slice(3);
  return FX_CURRENCIES.has(base) && FX_CURRENCIES.has(quote) ? [base, quote] : null;
}

/**
 * Countries whose high-impact events pause `symbol`: USD for the macro symbols,
 * either currency for a forex pair, none otherwise.
 */
export function eventCountriesFor(symbol: string): string[] {
  const fx = fxCurrencies(symbol);
  if (fx) return fx;
  return MACRO_BLACKOUT_SYMBOLS.includes(symbol) ? ["USD"] : [];
}

/** Crypto reprices hard at the US cash open (09:30 New York), as BTCUSD did on 18 Dec. */
export function pausedAtUsOpen(symbol: string): boolean {
  return isCrypto(symbol);
}

export interface NewsWindow {
  start: Date;
  end: Date;
  label: string;
}

const nyParts = (d: Date) => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return { weekday: get("weekday"), hour: Number(get("hour")), minute: Number(get("minute")) };
};

/** 09:30 New York on the UTC date of `day`, or null on a weekend. US holidays are not excluded. */
export function usCashOpen(day: Date): Date | null {
  const base = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate());
  for (const utcHour of [13, 14]) {
    const candidate = new Date(base + utcHour * 3_600_000 + 30 * 60_000);
    const ny = nyParts(candidate);
    if (ny.hour === 9 && ny.minute === 30) {
      return ny.weekday === "Sat" || ny.weekday === "Sun" ? null : candidate;
    }
  }
  return null;
}

/** News and US-open windows for `symbol` that overlap [from, to]. */
export function newsWindows(symbol: string, from: Date, to: Date, events: any[] | null | undefined): NewsWindow[] {
  const pad = NEWS_WINDOW_MIN * 60_000;
  const out: NewsWindow[] = [];
  const countries = eventCountriesFor(symbol);
  if (countries.length > 0) {
    for (const e of events ?? []) {
      if (e?.impact !== "High" || !countries.includes(e?.country)) continue;
      const t = new Date(e.date).getTime();
      if (!Number.isFinite(t)) continue;
      out.push({ start: new Date(t - pad), end: new Date(t + pad), label: String(e.title ?? "High-impact USD event") });
    }
  }
  if (pausedAtUsOpen(symbol)) {
    for (let d = from.getTime() - 86_400_000; d <= to.getTime() + 86_400_000; d += 86_400_000) {
      const open = usCashOpen(new Date(d));
      if (open) out.push({ start: new Date(open.getTime() - pad), end: new Date(open.getTime() + pad), label: "US cash open" });
    }
  }
  return out
    .filter((w) => w.end.getTime() >= from.getTime() && w.start.getTime() <= to.getTime())
    .sort((a, b) => a.start.getTime() - b.start.getTime());
}

/** The window `now` is inside, if any. */
export function activeNewsWindow(symbol: string, now: Date, events: any[] | null | undefined): NewsWindow | null {
  return newsWindows(symbol, now, now, events)[0] ?? null;
}

/**
 * When an unfilled limit order placed `now` should be pulled: after `ttlMs`, or when
 * the next news window starts, whichever comes first.
 */
export function orderDeadline(symbol: string, now: Date, ttlMs: number, events: any[] | null | undefined): { at: Date; reason: string } {
  const ttlEnd = new Date(now.getTime() + ttlMs);
  const next = newsWindows(symbol, now, ttlEnd, events).find((w) => w.start.getTime() > now.getTime());
  return next && next.start < ttlEnd
    ? { at: next.start, reason: `pulled before ${next.label}` }
    : { at: ttlEnd, reason: "order lifetime" };
}
