/**
 * Central-bank regime detection from stored headlines, for validateCentralBankIntervention
 * (agent-risk.ts). Pure, so it runs under node --test.
 *
 * Each pattern is tested against one headline or calendar item at a time. Until 24 Dec 2026 every
 * item was joined into one ~30 KB string and tested with greedy `.*` patterns, so "japan" in one
 * headline and "currency ... warn" in another made a match: USDJPY longs were vetoed hourly from
 * 23 Dec 11:36 to 24 Dec 10:36 UTC with no intervention story in the news. A BoJ rate hike is
 * monetary policy, not currency intervention, so it no longer counts.
 */

const JPY_INTERVENTION: RegExp[] = [
  /bank of japan.*interven/i,
  /\bboj\b.*interven/i,
  /yen.*intervention/i,
  /kanda.*intervention/i,
  /\bmof\b.*currency intervention/i,
  /japan.*currency.*warn/i,
];

const CHF_INTERVENTION: RegExp[] = [/\bsnb\b.*interven/i, /swiss national bank.*interven/i];

const HAWKISH_FED: RegExp[] = [/hawkish fed/i, /higher for longer/i, /yield surge/i, /rate hike expected/i];
const DOVISH_FED: RegExp[] = [/dovish fed/i, /rate cut/i];

/** The first item that matches any pattern, or null. */
export function firstMatch(items: string[], patterns: RegExp[]): string | null {
  for (const item of items) {
    const text = String(item ?? "");
    if (patterns.some((p) => p.test(text))) return text;
  }
  return null;
}

export interface InterventionRegime {
  /** The headline that showed a JPY intervention or official warning, or null. */
  jpy: string | null;
  /** The headline that showed SNB intervention, or null. */
  chf: string | null;
  /** A hawkish-Fed headline, when no item reads dovish; otherwise null. */
  hawkishFed: string | null;
}

export function interventionRegime(items: string[]): InterventionRegime {
  const hawkish = firstMatch(items, HAWKISH_FED);
  return {
    jpy: firstMatch(items, JPY_INTERVENTION),
    chf: firstMatch(items, CHF_INTERVENTION),
    hawkishFed: hawkish && !firstMatch(items, DOVISH_FED) ? hawkish : null,
  };
}

/** Shortened headline for a rejection reason. */
export function quoteHeadline(text: string, max = 140): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 3)}...` : t;
}
