/**
 * Headers for agent-to-agent calls (e.g. agent-day -> agent-trade).
 *
 * Always authenticates with x-webhook-secret = WEBHOOK_SECRET. There is deliberately no
 * fallback secret: when WEBHOOK_SECRET is unset this logs an error and returns null, and the
 * caller must skip the call.
 */
export function internalAgentHeaders(
  options: { includeServiceRole?: boolean; caller?: string } = {},
): Record<string, string> | null {
  const webhookSecret = Deno.env.get("WEBHOOK_SECRET");
  if (!webhookSecret) {
    console.error(`[${options.caller ?? "internal-call"}] WEBHOOK_SECRET is not set; skipping inter-agent call.`);
    return null;
  }
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "x-webhook-secret": webhookSecret,
  };
  if (options.includeServiceRole) {
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (serviceKey) headers["Authorization"] = `Bearer ${serviceKey}`;
  }
  return headers;
}
