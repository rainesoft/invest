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
