// SHA-256 helpers shared by the edge functions and the app.
//
// hashBar's output is stored in market_data_pti.hash and compared on every
// feed write to decide whether a bar is a new revision. Changing the string
// format or encoding here would make every stored bar look changed, so the
// format is pinned by hash.test.ts.

/** Lowercase hex SHA-256 of a UTF-8 string. */
export async function computeHash(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const buf = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export interface HashableBar {
  t: unknown;
  o: unknown;
  h: unknown;
  l: unknown;
  c: unknown;
  v: unknown;
}

/** Hash of one OHLCV bar as stored in market_data_pti.hash: sha256("t|o|h|l|c|v"). */
export function hashBar(b: HashableBar): Promise<string> {
  return computeHash(`${b.t}|${b.o}|${b.h}|${b.l}|${b.c}|${b.v}`);
}
