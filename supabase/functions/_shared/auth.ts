/**
 * Shared request authentication helpers for edge functions.
 *
 * Every function runs with verify_jwt = false (see supabase/config.toml), so these
 * checks are the only gate in front of each handler. All helpers fail closed:
 * a missing env secret never matches anything.
 */

const encoder = new TextEncoder();

/** Constant-time string comparison. Returns false when either side is empty. */
export function safeEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const ab = encoder.encode(a);
  const bb = encoder.encode(b);
  // Compare against a same-length buffer so timing does not depend on where the first mismatch is.
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i] ^ (bb[i % bb.length] ?? 0);
  }
  return diff === 0;
}

export function bearerToken(req: Request): string | null {
  const header = req.headers.get("Authorization");
  if (!header || !header.startsWith("Bearer ")) return null;
  return header.slice("Bearer ".length).trim() || null;
}

/** True when the request carries the project's service-role key as a bearer token. */
export function isServiceRoleRequest(req: Request): boolean {
  return safeEqual(bearerToken(req), Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"));
}

/** True when `x-cron-secret` matches CRON_SECRET (pg_cron jobs). */
export function isCronRequest(req: Request): boolean {
  return safeEqual(req.headers.get("x-cron-secret"), Deno.env.get("CRON_SECRET"));
}

/** True when `x-webhook-secret` matches WEBHOOK_SECRET (database triggers / inter-agent calls). */
export function isWebhookRequest(req: Request): boolean {
  return safeEqual(req.headers.get("x-webhook-secret"), Deno.env.get("WEBHOOK_SECRET"));
}

/** True when `x-vps-secret` matches VPS_SECRET_KEY (MT5 bridge EA). */
export function isVpsRequest(req: Request): boolean {
  return safeEqual(req.headers.get("x-vps-secret"), Deno.env.get("VPS_SECRET_KEY"));
}

/** Any trusted internal caller: service role, cron, or database webhook. */
export function isInternalRequest(req: Request): boolean {
  return isServiceRoleRequest(req) || isCronRequest(req) || isWebhookRequest(req);
}

export function unauthorized(message = "Unauthorized"): Response {
  return new Response(JSON.stringify({ error: message }), {
    status: 401,
    headers: { "Content-Type": "application/json" },
  });
}
