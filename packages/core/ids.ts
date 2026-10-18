/**
 * Deterministic RFC 4122-shaped UUID (version 5 layout, SHA-256 based) derived from `parts`.
 * The same inputs always produce the same id, so inserting a row keyed by it twice fails on the
 * primary key instead of creating a duplicate (used for idempotent user_trades fan-out).
 */
export async function deterministicUuid(...parts: Array<string | number>): Promise<string> {
  const input = parts.map((p) => String(p)).join("|");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input)));
  const bytes = digest.slice(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50; // version 5
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
