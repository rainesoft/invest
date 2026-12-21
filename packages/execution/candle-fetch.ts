/**
 * Try each broker name for a symbol until one returns candles, keeping a short
 * reason for every failed attempt so the caller can log why the live feed missed.
 * Retries once, after a short pause, when a failure looks temporary (rate limit,
 * server error or an empty answer). Timeouts are not retried: each already took
 * 20 s, and an index has up to five broker names, so a retry could overrun the
 * 150 s function limit. Pure apart from the injected fetcher.
 */

export type CandleFetcher = (brokerSymbol: string) => Promise<unknown>;

export interface CandleFetchResult {
  candles: any[];
  /** The broker name that answered, or null when every attempt failed. */
  brokerSymbol: string | null;
  /** One entry per failed attempt, e.g. "USTEC: 429 rate limited". */
  failures: string[];
}

/** Short, single-line reason for a failed attempt. Never includes headers or tokens. */
export function describeFailure(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === "TimeoutError" || err.name === "AbortError") return "timeout";
    const m = err.message.match(/error (\d{3}):\s*([\s\S]*)/i);
    if (m) return `${m[1]} ${m[2].replace(/\s+/g, " ").trim().slice(0, 80)}`.trim();
    return err.message.replace(/\s+/g, " ").slice(0, 80);
  }
  return String(err).slice(0, 80);
}

/** Rate limits, server errors and empty answers are worth one more try; a 404 or a timeout is not. */
export function isTemporary(reason: string): boolean {
  return reason === "empty" || /^(429|5\d\d)\b/.test(reason);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function fetchFirstCandles(
  candidates: string[],
  fetcher: CandleFetcher,
  opts: { retryDelayMs?: number; wait?: (ms: number) => Promise<unknown> } = {},
): Promise<CandleFetchResult> {
  const wait = opts.wait ?? sleep;
  const failures: string[] = [];
  let retryable: string[] = [];

  const attempt = async (names: string[], pass: string) => {
    retryable = [];
    for (const name of names) {
      try {
        const res = await fetcher(name);
        if (Array.isArray(res) && res.length > 0) return { candles: res, brokerSymbol: name };
        failures.push(`${name}${pass}: empty`);
        retryable.push(name);
      } catch (err) {
        const reason = describeFailure(err);
        failures.push(`${name}${pass}: ${reason}`);
        if (isTemporary(reason)) retryable.push(name);
      }
    }
    return null;
  };

  const first = await attempt(candidates, "");
  if (first) return { ...first, failures };
  if (retryable.length > 0) {
    await wait(opts.retryDelayMs ?? 1_000);
    const second = await attempt([...retryable], " (retry)");
    if (second) return { ...second, failures };
  }
  return { candles: [], brokerSymbol: null, failures };
}
