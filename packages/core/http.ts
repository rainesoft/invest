/**
 * fetch() with a hard timeout for code under packages/ (edge functions should use
 * supabase/functions/_shared/http.ts, which has the same contract).
 */
export const DEFAULT_TIMEOUT_MS = 15_000;

export function fetchWithTimeout(
  input: string | URL | Request,
  init: RequestInit = {},
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<Response> {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
  return fetch(input, { ...init, signal });
}
