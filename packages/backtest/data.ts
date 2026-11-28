/**
 * Turning raw rows into clean, ascending bars. Pure (no I/O) so it is testable anywhere;
 * the Supabase loader lives in supabase-loader.ts (Deno only).
 */
import type { Bar } from "./types.ts";

export interface PtiRow {
  ts: string;
  o: number | string | null;
  h: number | string | null;
  l: number | string | null;
  c: number | string | null;
  v?: number | string | null;
  revision?: number | null;
}

/**
 * Which revision of a bar to use from `market_data_pti`.
 * - FIRST: the bar as it was first recorded, i.e. what the live agents actually saw. Use this for
 *   honest backtests (no hindsight from later corrections).
 * - LATEST: the corrected bar. Use only for research where accuracy beats realism.
 */
export type RevisionPolicy = "FIRST" | "LATEST";

const toNum = (x: unknown) => (x === null || x === undefined || x === "" ? NaN : Number(x));

/** Collapse revisions, drop malformed bars, sort ascending. */
export function barsFromPtiRows(rows: PtiRow[], policy: RevisionPolicy = "FIRST"): Bar[] {
  const chosen = new Map<number, PtiRow>();
  for (const r of rows) {
    const key = Date.parse(r.ts);
    if (!Number.isFinite(key)) continue;
    const prev = chosen.get(key);
    const rev = r.revision ?? 0;
    const prevRev = prev?.revision ?? 0;
    if (!prev || (policy === "FIRST" ? rev < prevRev : rev > prevRev)) chosen.set(key, r);
  }
  return cleanBars(
    [...chosen.values()].map((r) => ({
      t: new Date(r.ts).toISOString(),
      o: toNum(r.o),
      h: toNum(r.h),
      l: toNum(r.l),
      c: toNum(r.c),
      v: toNum(r.v ?? 0) || 0,
    })),
  );
}

/** Drop bars with missing/inconsistent prices and duplicate timestamps; sort ascending. */
export function cleanBars(bars: Bar[]): Bar[] {
  const seen = new Set<number>();
  const out: Bar[] = [];
  for (const b of bars) {
    const t = Date.parse(b.t);
    if (!Number.isFinite(t) || seen.has(t)) continue;
    const { o, h, l, c } = b;
    if (![o, h, l, c].every((x) => Number.isFinite(x) && x > 0)) continue;
    if (h < Math.max(o, c, l) || l > Math.min(o, c, h)) continue;
    seen.add(t);
    out.push({ ...b, t: new Date(t).toISOString() });
  }
  return out.sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
}

/**
 * Parse OHLCV CSV (e.g. an MT5 or broker export). Header names are matched loosely:
 * time|timestamp|date|t, open|o, high|h, low|l, close|c, volume|tick_volume|vol|v.
 * MT5 exports with separate <DATE> and <TIME> columns are joined.
 */
export function parseCsvBars(text: string): Bar[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "");
  if (lines.length < 2) return [];
  const sep = lines[0].includes("\t") ? "\t" : lines[0].includes(";") ? ";" : ",";
  const header = lines[0].split(sep).map((h) => h.trim().toLowerCase().replace(/[<>"]/g, ""));
  const find = (...names: string[]) => header.findIndex((h) => names.includes(h));
  const iTime = find("time", "timestamp", "datetime", "t", "ts");
  const iDate = find("date");
  const iO = find("open", "o");
  const iH = find("high", "h");
  const iL = find("low", "l");
  const iC = find("close", "c");
  const iV = find("volume", "tick_volume", "tickvol", "vol", "v");
  if ([iO, iH, iL, iC].some((i) => i < 0) || (iTime < 0 && iDate < 0)) {
    throw new Error(`CSV needs time/date, open, high, low, close columns; got: ${header.join(", ")}`);
  }
  const bars: Bar[] = [];
  for (const line of lines.slice(1)) {
    const f = line.split(sep).map((x) => x.trim().replace(/"/g, ""));
    let ts = iTime >= 0 ? f[iTime] : "";
    if (iDate >= 0 && iDate !== iTime) ts = `${f[iDate]}${ts ? " " + ts : ""}`;
    ts = ts.replace(/^(\d{4})\.(\d{2})\.(\d{2})/, "$1-$2-$3"); // MT5 2026.01.31
    if (/^\d{10,13}$/.test(ts)) ts = new Date(Number(ts) * (ts.length === 10 ? 1000 : 1)).toISOString();
    else if (!/[zZ]|[+-]\d{2}:?\d{2}$/.test(ts)) ts = ts.replace(" ", "T") + "Z"; // treat as UTC
    bars.push({ t: ts, o: Number(f[iO]), h: Number(f[iH]), l: Number(f[iL]), c: Number(f[iC]), v: iV >= 0 ? Number(f[iV]) || 0 : 0 });
  }
  return cleanBars(bars);
}
