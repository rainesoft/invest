// One sender for Telegram Bot API sendMessage calls made by the edge functions.
//
// It never throws and never logs: callers decide what a failure means (some
// only log, some return an error response). The bot token is part of the
// request URL, so any network error is returned with the token redacted.

export const TELEGRAM_TIMEOUT_MS = 10_000;

export type TelegramParseMode = "HTML" | "MarkdownV2" | "Markdown";

export interface TelegramMessage {
  token: string;
  chatId: string | number;
  text: string;
  /** Omitted from the payload when not given (plain text). */
  parseMode?: TelegramParseMode;
  /** Sent as reply_markup when given, e.g. { inline_keyboard: [...] }. */
  replyMarkup?: unknown;
  /** Sent as disable_web_page_preview when given. */
  disablePreview?: boolean;
}

export interface TelegramResult {
  /** True when Telegram answered with a 2xx status. */
  ok: boolean;
  /** HTTP status, when Telegram answered. */
  status?: number;
  /** Raw response body, read only when the status is not 2xx. */
  body?: string;
  /** Telegram's error description from that body, when it is JSON. */
  description?: string;
  /** The network, timeout or body-read error, with the token redacted. */
  error?: Error;
}

/** Copies an error with every occurrence of the token replaced. */
function redact(err: unknown, token: string): Error {
  const scrub = (s: string) => (token ? s.split(token).join("<redacted>") : s);
  const source = err instanceof Error ? err : new Error(String(err));
  const copy = new Error(scrub(source.message));
  copy.name = source.name;
  if (source.stack) copy.stack = scrub(source.stack);
  return copy;
}

export function telegramPayload(msg: TelegramMessage): Record<string, unknown> {
  const payload: Record<string, unknown> = { chat_id: msg.chatId, text: msg.text };
  if (msg.parseMode !== undefined) payload.parse_mode = msg.parseMode;
  if (msg.replyMarkup !== undefined) payload.reply_markup = msg.replyMarkup;
  if (msg.disablePreview !== undefined) payload.disable_web_page_preview = msg.disablePreview;
  return payload;
}

export async function sendTelegramMessage(msg: TelegramMessage): Promise<TelegramResult> {
  let res: Response;
  try {
    res = await fetch(`https://api.telegram.org/bot${msg.token}/sendMessage`, {
      signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(telegramPayload(msg)),
    });
  } catch (err) {
    return { ok: false, error: redact(err, msg.token) };
  }
  if (res.ok) return { ok: true, status: res.status };

  let body: string;
  try {
    body = await res.text();
  } catch (err) {
    return { ok: false, status: res.status, error: redact(err, msg.token) };
  }
  let description: string | undefined;
  try {
    const parsed = JSON.parse(body);
    if (parsed && typeof parsed.description === "string") description = parsed.description;
  } catch {
    // Not JSON: the raw body is still returned.
  }
  return { ok: false, status: res.status, body, description };
}

/** Telegram rejects a message over 4096 characters; leave room for a part marker. */
export const TELEGRAM_CHUNK_CHARS = 4000;

/**
 * Splits text into parts of at most `max` characters, breaking at a blank line, then at a
 * line break, then at a space, and only mid-word when a single word is longer than `max`.
 */
export function splitTelegramText(text: string, max: number = TELEGRAM_CHUNK_CHARS): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    const window = rest.slice(0, max);
    let cut = window.lastIndexOf("\n\n");
    if (cut < max / 2) cut = window.lastIndexOf("\n");
    if (cut < max / 2) cut = window.lastIndexOf(" ");
    if (cut <= 0) cut = max;
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest.length > 0) parts.push(rest);
  return parts;
}

export interface LongTelegramResult {
  /** True when every part was delivered. */
  ok: boolean;
  parts: number;
  delivered: number;
  /** Parts sent as plain text because Telegram rejected their formatting. */
  plainFallbacks: number;
  /** The first failure, for logging. */
  firstError?: string;
}

/**
 * Sends text of any length as one or more messages. A part that Telegram refuses with 400
 * (usually unbalanced Markdown or HTML, for example a code block cut in two) is sent again
 * as plain text, so the content still arrives.
 */
export async function sendLongTelegramMessage(msg: TelegramMessage): Promise<LongTelegramResult> {
  const chunks = splitTelegramText(msg.text);
  const result: LongTelegramResult = { ok: true, parts: chunks.length, delivered: 0, plainFallbacks: 0 };
  for (const [i, chunk] of chunks.entries()) {
    const text = chunks.length > 1 ? `${chunk}\n\n(${i + 1}/${chunks.length})` : chunk;
    let res = await sendTelegramMessage({ ...msg, text, replyMarkup: i === chunks.length - 1 ? msg.replyMarkup : undefined });
    if (!res.ok && res.status === 400 && msg.parseMode !== undefined) {
      res = await sendTelegramMessage({ ...msg, text, parseMode: undefined, replyMarkup: undefined });
      if (res.ok) result.plainFallbacks++;
    }
    if (res.ok) {
      result.delivered++;
    } else {
      result.ok = false;
      result.firstError ??= res.error?.message ?? `HTTP ${res.status}: ${res.description ?? res.body ?? "no body"}`;
    }
  }
  if (chunks.length === 0) result.ok = false;
  return result;
}
