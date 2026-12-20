/**
 * Download candle history from MetaApi into CSV files for the setup backtests.
 *
 *   node --experimental-strip-types scripts/research/fetch-history.ts \
 *     --symbols XAUUSD,US30 --timeframes 30m,1h --years 2 --out data/history
 *
 * Needs META_API_TOKEN and META_API_ACCOUNT_ID (and optionally METAAPI_REGION, default london)
 * in the environment. They are never printed.
 *
 * --upsert also inserts the bars into invest.market_data_pti through the Supabase Management API
 * (needs SUPABASE_ACCESS_TOKEN and SUPABASE_PROJECT_REF). Existing rows are left untouched
 * (ON CONFLICT DO NOTHING), so bars the agents already cached keep their first-seen values.
 * Off by default: it writes to the live database.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { barsToCsv, dropFormingBar, fetchHistory } from "../../packages/backtest/metaapi-history.ts";
import type { Bar } from "../../packages/backtest/types.ts";

function flag(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith("--") ? "true" : v;
}

const symbols = (flag("symbols", "XAUUSD,XAGUSD,US30,UKOIL,USOIL,BTCUSD,ETHUSD") as string).split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
const timeframes = (flag("timeframes", "30m,1h") as string).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const years = Number(flag("years", "2"));
const out = flag("out", "data/history") as string;
const upsert = flag("upsert") === "true";

const SAFE = /^[A-Z0-9._]{2,20}$/;
for (const s of symbols) if (!SAFE.test(s)) throw new Error(`Bad symbol ${s}`);
for (const tf of timeframes) if (!/^\d{1,2}[mhdw]$/.test(tf)) throw new Error(`Bad timeframe ${tf}`);

const token = process.env.META_API_TOKEN ?? "";
const accountId = process.env.META_API_ACCOUNT_ID ?? "";
if (!token || !accountId) {
  console.error("META_API_TOKEN and META_API_ACCOUNT_ID must be set.");
  process.exit(2);
}
const region = process.env.METAAPI_REGION || "london";
const from = new Date(Date.now() - years * 365 * 86_400_000).toISOString();

async function insertBars(symbol: string, timeframe: string, bars: Bar[]): Promise<number> {
  const pat = process.env.SUPABASE_ACCESS_TOKEN ?? "";
  const ref = process.env.SUPABASE_PROJECT_REF ?? "";
  if (!pat || !/^[a-z0-9]{20}$/.test(ref)) throw new Error("--upsert needs SUPABASE_ACCESS_TOKEN and SUPABASE_PROJECT_REF");
  let inserted = 0;
  const CHUNK = 1000;
  for (let i = 0; i < bars.length; i += CHUNK) {
    const rows = bars.slice(i, i + CHUNK).filter((b) => [b.o, b.h, b.l, b.c, b.v].every(Number.isFinite));
    if (rows.length === 0) continue;
    // Values are numbers and ISO strings produced by this script; symbol/timeframe are validated above.
    const values = rows.map((b) =>
      `('${symbol}','${timeframe}','${new Date(b.t).toISOString()}',${b.o},${b.h},${b.l},${b.c},${b.v},0,'${b.t}_${b.o}_${b.c}')`
    ).join(",");
    const query = `with ins as (insert into invest.market_data_pti (symbol,timeframe,ts,o,h,l,c,v,revision,hash) values ${values} ` +
      `on conflict (symbol,timeframe,ts) do nothing returning 1) select count(*)::int as n from ins`;
    const res = await fetch(`https://api.supabase.com/v1/projects/${ref}/database/query`, {
      method: "POST",
      headers: { authorization: `Bearer ${pat}`, "content-type": "application/json" },
      body: JSON.stringify({ query }),
    });
    if (!res.ok) throw new Error(`Management API ${res.status} inserting ${symbol} ${timeframe}`);
    const body = (await res.json()) as Array<{ n: number }>;
    inserted += body?.[0]?.n ?? 0;
  }
  return inserted;
}

mkdirSync(out, { recursive: true });
const summary: string[] = ["| Symbol | Timeframe | Bars | From | To | Inserted |", "|---|---|---|---|---|---|"];
let failures = 0;
for (const symbol of symbols) {
  for (const timeframe of timeframes) {
    try {
      const bars = dropFormingBar(
        await fetchHistory(symbol, timeframe, { token, accountId, region, from, pauseMs: 250, log: (m) => console.log(m) }),
        timeframe,
      );
      writeFileSync(join(out, `${symbol}_${timeframe}.csv`), barsToCsv(bars));
      const inserted = upsert && bars.length > 0 ? await insertBars(symbol, timeframe, bars) : 0;
      summary.push(`| ${symbol} | ${timeframe} | ${bars.length} | ${bars[0]?.t.slice(0, 10) ?? "-"} | ${bars.at(-1)?.t.slice(0, 16) ?? "-"} | ${upsert ? inserted : "-"} |`);
      if (bars.length === 0) failures++;
    } catch (e) {
      failures++;
      console.error(`${symbol} ${timeframe}: ${(e as Error).message}`);
      summary.push(`| ${symbol} | ${timeframe} | error | | | |`);
    }
  }
}
const md = `## History download (${years}y, region ${region})\n\n${summary.join("\n")}\n`;
console.log(md);
writeFileSync(join(out, "SUMMARY.md"), md);
if (failures === symbols.length * timeframes.length) process.exit(1);
