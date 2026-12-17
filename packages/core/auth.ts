/**
 * Constant-time secret comparison for webhook/cron/service-role checks.
 *
 * Both values are hashed with SHA-256 first so the comparison always runs over
 * 32 bytes, whatever the input lengths, and never short-circuits on the first
 * differing character. An empty or missing expected value never matches.
 */
export async function safeEqual(
  provided: string | null | undefined,
  expected: string | null | undefined,
): Promise<boolean> {
  if (!provided || !expected) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(provided)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}
