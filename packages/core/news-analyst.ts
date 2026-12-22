/**
 * Rules for the managed news analyst (raine-news, Claude Managed Agents).
 *
 * The model researches the news and explains its view; this code decides what is
 * stored. Pure functions (plus Web Crypto HMAC), so every rule is testable without
 * network calls. Assessments are shadow rows in invest.market_context under the
 * persona NEWS_ANALYST_SHADOW; nothing that trades reads them.
 */
import { SOCIAL_NEWS_DOMAINS, isSocialSource } from "./news-quality.ts";

/** market_context persona for the shadow agent. Every live reader must exclude it. */
export const NEWS_SHADOW_PERSONA = "NEWS_ANALYST_SHADOW";
/** The persona of the current news agent (agent-news), which the shadow is compared with. */
export const MACRO_SCOUT_PERSONA = "MACRO_SCOUT";

/** Tier-1 symbols agent-news scores (T1_SYMBOLS in supabase/functions/agent-news, minus NONE). */
export const NEWS_DEFAULT_SYMBOLS = ["BTCUSD", "ETHUSD", "XAUUSD", "XAGUSD", "UKOIL", "USOIL", "US30"];
/** The seven forex majors the raine-news-fx-hourly deployment assesses (managed-agents/deployments/news-fx-hourly.yaml). */
export const NEWS_FX_MAJORS = ["EURUSD", "GBPUSD", "USDJPY", "AUDUSD", "USDCHF", "USDCAD", "NZDUSD"];
/**
 * Every symbol raine-news may assess: agent-news's T2_SYMBOLS (minus NONE) plus USDCHF and
 * USDCAD, which agent-news does not cover but agent-day trades as forex majors.
 */
export const NEWS_SYMBOLS = [
  "EURJPY", "EURUSD", "GBPUSD", "USDJPY", "AUDUSD", "NZDUSD", "USDCHF", "USDCAD", "AUDJPY", "CADJPY", "EURGBP",
  "BTCUSD", "ETHUSD", "XAUUSD", "XAGUSD", "UKOIL", "USOIL", "US30", "NAS100",
];

export const MACRO_BIASES = ["BULLISH", "BEARISH", "NEUTRAL"] as const;
export type MacroBias = typeof MACRO_BIASES[number];

/** Headlines older than this are not offered (agent-news uses the same 24 h default). */
export const MAX_HEADLINE_AGE_HOURS = 24;
/** Evidence older than this is stored but does not count as an independent source. */
export const MAX_EVIDENCE_AGE_HOURS = 72;
/** A non-NEUTRAL bias needs at least this many independent, recent, non-social sources. */
export const MIN_INDEPENDENT_SOURCES = 2;
export const NARRATIVE_MAX = 1200;
export const CLAIM_MAX = 300;
export const MAX_EVIDENCE_ITEMS = 10;
export const MIN_HORIZON_HOURS = 1;
export const MAX_HORIZON_HOURS = 24;
export const DEFAULT_HORIZON_HOURS = 4;
/** A forced-NEUTRAL row keeps at most this confidence: thin evidence is not a strong view. */
export const FORCED_NEUTRAL_MAX_CONFIDENCE = 50;
/** A headline_id is honoured for this long after get_headlines issued it (one run, with slack). */
export const HEADLINE_ID_TTL_HOURS = 3;

/** True when the timestamp parses, is at most maxAgeHours old and at most 1 h in the future. */
export function isFreshTimestamp(raw: unknown, now: Date = new Date(), maxAgeHours = MAX_HEADLINE_AGE_HOURS): boolean {
  if (typeof raw !== "string" || !raw.trim()) return false;
  const t = Date.parse(raw.trim());
  if (!Number.isFinite(t)) return false;
  const ageMs = now.getTime() - t;
  return ageMs <= maxAgeHours * 3_600_000 && ageMs >= -3_600_000;
}

/** Lower-case host without www./m./amp. prefixes, or null when the URL is not http(s). */
export function httpHost(url: unknown): string | null {
  if (typeof url !== "string") return null;
  try {
    const u = new URL(url.trim());
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    const host = u.hostname.toLowerCase().replace(/^(?:www|m|amp)\./, "");
    return host.includes(".") ? host : null;
  } catch {
    return null;
  }
}

// Second-level suffixes where the publisher is the third label (bbc.co.uk, ecb.europa.eu).
const SECOND_LEVEL = new Set([
  "co.uk", "org.uk", "gov.uk", "ac.uk", "com.au", "net.au", "gov.au", "co.jp", "or.jp", "go.jp",
  "co.nz", "com.sg", "gov.sg", "co.za", "com.br", "com.cn", "com.hk", "co.in", "europa.eu",
]);

/** The publisher's domain, so two pages from one outlet count once (uk.reuters.com -> reuters.com). */
export function publisherDomain(host: string): string {
  const labels = host.split(".");
  if (labels.length <= 2) return host;
  const lastTwo = labels.slice(-2).join(".");
  return SECOND_LEVEL.has(lastTwo) ? labels.slice(-3).join(".") : lastTwo;
}

export interface HeadlineQueryPlan {
  tavily: string[];
  rss: string[];
}

const MACRO_POLICY_QUERY =
  "Federal Reserve Powell ECB Lagarde BOJ Ueda interest rate decision policy statement speech breaking";
const RSS_MACRO = ["https://www.forexlive.com/feed/news", "https://feeds.content.dowjones.io/public/rss/mw_topstories"];
const RSS_CRYPTO = "https://cointelegraph.com/rss";

/**
 * The searches agent-news runs, narrowed to one symbol's asset class: the macro-policy
 * query for everything, plus the gold/yields, oil or crypto query where it applies.
 */
export function headlineQueriesFor(symbol: string): HeadlineQueryPlan {
  const s = symbol.toUpperCase();
  const tavily = [MACRO_POLICY_QUERY];
  if (s.startsWith("XAU") || s.startsWith("XAG")) {
    tavily.push("Gold XAUUSD US 10-year Treasury yields Dollar Index DXY inflation CPI NFP reaction outlook breaking");
  } else if (s.includes("OIL")) {
    tavily.push("Crude oil Brent WTI OPEC output geopolitical conflict Red Sea Middle East supply disruption breaking");
  } else if (s.startsWith("BTC") || s.startsWith("ETH")) {
    tavily.push("Bitcoin BTC Ethereum crypto institutional ETF inflows regulation SEC breaking");
  } else if (s === "US30" || s === "NAS100") {
    tavily.push("US stocks Dow Jones Nasdaq earnings Treasury yields recession tariffs market reaction breaking");
  } else {
    tavily.push(`${s.slice(0, 3)} ${s.slice(3)} ${s} central bank policy interest rates Treasury yields breaking forex`);
  }
  const rss = s.startsWith("BTC") || s.startsWith("ETH") ? [RSS_CRYPTO, ...RSS_MACRO] : [...RSS_MACRO];
  return { tavily, rss };
}

/** Currencies whose high-impact events matter for a symbol (USD always). */
export function currenciesFor(symbol: string): string[] {
  const s = symbol.toUpperCase();
  const out = new Set(["USD"]);
  if (/^[A-Z]{6}$/.test(s) && !s.startsWith("XAU") && !s.startsWith("XAG") && !s.startsWith("BTC") && !s.startsWith("ETH")) {
    out.add(s.slice(0, 3));
    out.add(s.slice(3));
  }
  return [...out];
}

export interface Headline {
  title: string;
  source: string;
  url: string;
  published_at: string;
  snippet?: string;
}

function decodeXml(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();
}

/** Items of an RSS feed with a title, an http(s) link and a publish date. */
export function parseRssItems(xml: string, limit = 5): { title: string; url: string; published_at: string }[] {
  const items = xml.match(/<item\b[\s\S]*?<\/item>/g) ?? [];
  const out: { title: string; url: string; published_at: string }[] = [];
  for (const item of items) {
    if (out.length >= limit) break;
    const title = decodeXml(item.match(/<title>([\s\S]*?)<\/title>/)?.[1] ?? "");
    const url = decodeXml(item.match(/<link>([\s\S]*?)<\/link>/)?.[1] ?? "");
    const date = decodeXml((item.match(/<pubDate>([\s\S]*?)<\/pubDate>/) ?? item.match(/<dc:date>([\s\S]*?)<\/dc:date>/))?.[1] ?? "");
    const t = Date.parse(date);
    if (!title || !httpHost(url) || !Number.isFinite(t)) continue;
    out.push({ title, url, published_at: new Date(t).toISOString() });
  }
  return out;
}

/**
 * Keep fresh, non-social headlines with a usable URL, newest first, one per URL and title.
 * Returns the kept headlines and how many were dropped as stale or social.
 */
export function filterHeadlines(
  raw: { title?: string | null; url?: string | null; published_at?: string | null; snippet?: string | null }[],
  now: Date = new Date(),
  maxAgeHours = MAX_HEADLINE_AGE_HOURS,
): { kept: Headline[]; stale: number; social: number } {
  let stale = 0;
  let social = 0;
  const seen = new Set<string>();
  const kept: Headline[] = [];
  for (const r of raw) {
    const title = String(r.title ?? "").trim();
    const host = httpHost(r.url);
    if (!title || !host) continue;
    if (!isFreshTimestamp(r.published_at, now, maxAgeHours)) { stale++; continue; }
    if (isSocialSource({ url: r.url, title })) { social++; continue; }
    const url = String(r.url).trim();
    if (seen.has(url) || seen.has(title.toLowerCase())) continue;
    seen.add(url);
    seen.add(title.toLowerCase());
    kept.push({
      title: title.slice(0, 300),
      source: host,
      url,
      published_at: new Date(Date.parse(String(r.published_at))).toISOString(),
      ...(r.snippet ? { snippet: String(r.snippet).replace(/\s+/g, " ").trim().slice(0, 400) } : {}),
    });
  }
  kept.sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at));
  return { kept, stale, social };
}

// ── headline_id: proves a URL came from get_headlines in this run, without server state ──

async function hmacHex(key: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(message)));
  return Array.from(sig.slice(0, 12), (b) => b.toString(16).padStart(2, "0")).join("");
}

const hourBucket = (d: Date) => Math.floor(d.getTime() / 3_600_000);

/** An opaque id for a headline: hour bucket + HMAC(url, hour). */
export async function headlineId(key: string, url: string, issuedAt: Date = new Date()): Promise<string> {
  const bucket = hourBucket(issuedAt);
  return `${bucket}.${await hmacHex(key, `raine-news-headline\n${bucket}\n${url.trim()}`)}`;
}

/** True when id was issued for this URL by headlineId with the same key in the last few hours. */
export async function verifyHeadlineId(key: string, url: string, id: unknown, now: Date = new Date()): Promise<boolean> {
  if (!key || typeof id !== "string") return false;
  const m = id.match(/^(\d{1,9})\.([0-9a-f]{24})$/);
  if (!m) return false;
  const bucket = Number(m[1]);
  const current = hourBucket(now);
  if (bucket > current || bucket < current - (HEADLINE_ID_TTL_HOURS - 1)) return false;
  const expected = await hmacHex(key, `raine-news-headline\n${bucket}\n${url.trim()}`);
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ m[2].charCodeAt(i);
  return diff === 0;
}

// ── submit_news_assessment checks ──

export interface EvidenceInput {
  url: string;
  source?: string;
  published_at: string;
  claim: string;
  headline_id?: string;
}

export interface NewsAssessmentInput {
  symbol: string;
  macro_bias: string;
  confidence: number;
  narrative: string;
  evidence?: EvidenceInput[];
  horizon_hours?: number;
}

export interface AcceptedEvidence {
  url: string;
  domain: string;
  publisher: string;
  source: string | null;
  published_at: string;
  claim: string;
  /** "headlines": issued by get_headlines in this run; "web": found by the agent's own search. */
  provenance: "headlines" | "web";
  /** Within MAX_EVIDENCE_AGE_HOURS, so it counts towards independence. */
  recent: boolean;
}

export interface NewsAssessmentCheck {
  ok: boolean;
  /** Set when ok is false: why nothing is stored. */
  error: string | null;
  requested_bias: MacroBias | null;
  macro_bias: MacroBias;
  forced_neutral_reason: string | null;
  confidence: number;
  horizon_hours: number;
  narrative: string;
  narrative_truncated: boolean;
  evidence: AcceptedEvidence[];
  rejected_evidence: { url: string; reason: string }[];
  independent_sources: string[];
}

/**
 * Check one submitted assessment. `verifiedIds` is the set of evidence indexes whose
 * headline_id verified (computed by the caller with verifyHeadlineId, which is async).
 */
export function checkNewsAssessment(
  a: NewsAssessmentInput,
  opts: { now?: Date; verifiedIds?: Set<number>; symbols?: string[] } = {},
): NewsAssessmentCheck {
  const now = opts.now ?? new Date();
  const symbols = opts.symbols ?? NEWS_SYMBOLS;
  const symbol = String(a.symbol ?? "").toUpperCase();
  const requested = (MACRO_BIASES as readonly string[]).includes(a.macro_bias) ? a.macro_bias as MacroBias : null;

  const rawConf = Number(a.confidence);
  let confidence = Number.isFinite(rawConf) ? Math.round(Math.min(100, Math.max(0, rawConf))) : 0;
  const rawHorizon = Number(a.horizon_hours);
  const horizon = Number.isFinite(rawHorizon)
    ? Math.round(Math.min(MAX_HORIZON_HOURS, Math.max(MIN_HORIZON_HOURS, rawHorizon)))
    : DEFAULT_HORIZON_HOURS;

  let narrative = String(a.narrative ?? "").replace(/\s+/g, " ").trim();
  const truncated = narrative.length > NARRATIVE_MAX;
  if (truncated) narrative = narrative.slice(0, NARRATIVE_MAX - 1).trimEnd() + "…";

  const base: NewsAssessmentCheck = {
    ok: false, error: null, requested_bias: requested, macro_bias: "NEUTRAL", forced_neutral_reason: null,
    confidence, horizon_hours: horizon, narrative, narrative_truncated: truncated,
    evidence: [], rejected_evidence: [], independent_sources: [],
  };
  if (!symbols.includes(symbol)) return { ...base, error: `unknown symbol ${symbol || "(empty)"}; use list_news_symbols` };
  if (!requested) return { ...base, error: "macro_bias must be BULLISH, BEARISH or NEUTRAL" };
  if (!narrative) return { ...base, error: "narrative is empty" };

  const items = Array.isArray(a.evidence) ? a.evidence : [];
  const seen = new Set<string>();
  items.forEach((e, i) => {
    const url = String(e?.url ?? "").trim();
    if (i >= MAX_EVIDENCE_ITEMS) { base.rejected_evidence.push({ url, reason: `more than ${MAX_EVIDENCE_ITEMS} items` }); return; }
    const host = httpHost(url);
    if (!host) { base.rejected_evidence.push({ url, reason: "not an http(s) URL" }); return; }
    if (isSocialSource({ url, title: e?.claim }) || SOCIAL_NEWS_DOMAINS.includes(host)) {
      base.rejected_evidence.push({ url, reason: "social media is not a source" }); return;
    }
    if (seen.has(url)) { base.rejected_evidence.push({ url, reason: "duplicate URL" }); return; }
    const t = Date.parse(String(e?.published_at ?? ""));
    if (!Number.isFinite(t)) { base.rejected_evidence.push({ url, reason: "published_at missing or not a date" }); return; }
    if (t - now.getTime() > 3_600_000) { base.rejected_evidence.push({ url, reason: "published_at is in the future" }); return; }
    const claim = String(e?.claim ?? "").replace(/\s+/g, " ").trim().slice(0, CLAIM_MAX);
    if (!claim) { base.rejected_evidence.push({ url, reason: "claim is empty" }); return; }
    seen.add(url);
    base.evidence.push({
      url, domain: host, publisher: publisherDomain(host),
      source: e?.source ? String(e.source).slice(0, 80) : null,
      published_at: new Date(t).toISOString(), claim,
      provenance: opts.verifiedIds?.has(i) ? "headlines" : "web",
      recent: isFreshTimestamp(new Date(t).toISOString(), now, MAX_EVIDENCE_AGE_HOURS),
    });
  });

  const independent = [...new Set(base.evidence.filter((e) => e.recent).map((e) => e.publisher))];
  base.independent_sources = independent;

  let bias: MacroBias = requested;
  if (bias !== "NEUTRAL" && independent.length < MIN_INDEPENDENT_SOURCES) {
    base.forced_neutral_reason =
      `${bias} needs at least ${MIN_INDEPENDENT_SOURCES} independent, non-social sources from the last ` +
      `${MAX_EVIDENCE_AGE_HOURS}h; got ${independent.length}`;
    bias = "NEUTRAL";
    confidence = Math.min(confidence, FORCED_NEUTRAL_MAX_CONFIDENCE);
  }
  return { ...base, ok: true, macro_bias: bias, confidence };
}

/** Start of the UTC hour: at most one shadow row per symbol per hour. */
export function hourStart(d: Date): Date {
  return new Date(hourBucket(d) * 3_600_000);
}
