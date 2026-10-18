/**
 * fetch() with a hard timeout. Upstreams (MetaAPI, OpenAI, Paystack, Telegram, ...)
 * must never be able to hang a function past its wall-clock limit mid-way through
 * a state change.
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
