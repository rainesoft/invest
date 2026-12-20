/**
 * Source and lifetime rules for headlines the macro scout turns into market context.
 * Pure functions, so the rules are testable without network calls.
 */

/** Social platforms: reposts and opinion, not reporting. */
export const SOCIAL_NEWS_DOMAINS = [
  "instagram.com", "facebook.com", "x.com", "twitter.com", "tiktok.com", "youtube.com",
  "threads.net", "reddit.com", "linkedin.com", "pinterest.com", "t.me", "medium.com",
];

const SOCIAL_TITLE = /\b(?:on|via)\s+(?:Instagram|Facebook|X|Twitter|TikTok|YouTube|Threads|Reddit|LinkedIn)\b\s*:?/i;

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\.|^m\./, "");
  } catch {
    return null;
  }
}

/** True when a search result is a social-media post rather than a news report. */
export function isSocialSource(result: { url?: string | null; title?: string | null }): boolean {
  const host = result.url ? hostOf(result.url) : null;
  if (host && SOCIAL_NEWS_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`))) return true;
  return SOCIAL_TITLE.test(String(result.title ?? ""));
}

export const BASE_CONTEXT_TTL_HOURS = 4;
export const THEME_CONTEXT_TTL_HOURS = 12;
/** Earlier same-symbol, same-bias contexts in the last 24 h that make a headline a running theme. */
export const THEME_MIN_PRIOR = 2;

/**
 * A single headline lives 4 hours. When the same bias on the same symbol has already been seen
 * at least twice in the last 24 hours (a theme that lasts days, like a supply shock), it lives 12.
 */
export function contextTtlHours(priorSameBiasLast24h: number): number {
  return priorSameBiasLast24h >= THEME_MIN_PRIOR ? THEME_CONTEXT_TTL_HOURS : BASE_CONTEXT_TTL_HOURS;
}
