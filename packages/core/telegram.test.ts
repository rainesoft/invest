import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { sendTelegramMessage, telegramPayload, TELEGRAM_TIMEOUT_MS } from "./telegram.ts";

// Every test mocks fetch: nothing here reaches api.telegram.org.
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

type Call = { url: string; init: RequestInit };
function mockFetch(respond: () => Response | Promise<Response>): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (url: any, init: any) => {
    calls.push({ url: String(url), init });
    return respond();
  }) as typeof fetch;
  return calls;
}

const TOKEN = "123456:TEST-TOKEN";

test("posts JSON to /bot<token>/sendMessage with a timeout signal", async () => {
  const calls = mockFetch(() => new Response('{"ok":true}', { status: 200 }));
  const res = await sendTelegramMessage({ token: TOKEN, chatId: "42", text: "<b>hi</b>", parseMode: "HTML", disablePreview: true });

  assert.deepEqual(res, { ok: true, status: 200 });
  assert.equal(calls.length, 1);
  const url = new URL(calls[0].url);
  assert.equal(url.host, "api.telegram.org");
  assert.equal(url.pathname, `/bot${TOKEN}/sendMessage`);
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(calls[0].init.headers, { "Content-Type": "application/json" });
  assert.ok(calls[0].init.signal instanceof AbortSignal);
  assert.equal(
    calls[0].init.body,
    JSON.stringify({ chat_id: "42", text: "<b>hi</b>", parse_mode: "HTML", disable_web_page_preview: true }),
  );
  assert.equal(TELEGRAM_TIMEOUT_MS, 10_000);
});

test("plain-text messages carry no parse_mode, reply_markup or preview flag", async () => {
  const calls = mockFetch(() => new Response("{}", { status: 200 }));
  await sendTelegramMessage({ token: TOKEN, chatId: 7, text: "*not markdown*" });
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { chat_id: 7, text: "*not markdown*" });
});

test("payload keeps the field order the functions sent before", () => {
  const markup = { inline_keyboard: [[{ text: "Upgrade", url: "https://raineinvest.com/dashboard" }]] };
  assert.equal(
    JSON.stringify(telegramPayload({ token: TOKEN, chatId: "1", text: "t", parseMode: "MarkdownV2", replyMarkup: markup, disablePreview: true })),
    JSON.stringify({ chat_id: "1", text: "t", parse_mode: "MarkdownV2", reply_markup: markup, disable_web_page_preview: true }),
  );
  assert.equal(
    JSON.stringify(telegramPayload({ token: TOKEN, chatId: "1", text: "t", parseMode: "HTML" })),
    JSON.stringify({ chat_id: "1", text: "t", parse_mode: "HTML" }),
  );
});

test("a non-2xx answer returns status, raw body and description without throwing", async () => {
  const body = '{"ok":false,"error_code":400,"description":"Bad Request: chat not found"}';
  mockFetch(() => new Response(body, { status: 400 }));
  const res = await sendTelegramMessage({ token: TOKEN, chatId: "1", text: "t" });
  assert.deepEqual(res, { ok: false, status: 400, body, description: "Bad Request: chat not found" });
});

test("a non-JSON error body is returned raw", async () => {
  mockFetch(() => new Response("Bad Gateway", { status: 502 }));
  const res = await sendTelegramMessage({ token: TOKEN, chatId: "1", text: "t" });
  assert.deepEqual(res, { ok: false, status: 502, body: "Bad Gateway", description: undefined });
});

test("a network error is returned, not thrown, with the token redacted", async () => {
  mockFetch(() => {
    throw new TypeError(`error sending request for url (https://api.telegram.org/bot${TOKEN}/sendMessage)`);
  });
  const res = await sendTelegramMessage({ token: TOKEN, chatId: "1", text: "t" });
  assert.equal(res.ok, false);
  assert.equal(res.status, undefined);
  assert.ok(res.error instanceof Error);
  assert.equal(res.error?.name, "TypeError");
  assert.ok(!res.error?.message.includes(TOKEN));
  assert.ok(!String(res.error?.stack).includes(TOKEN));
  assert.match(res.error!.message, /bot<redacted>\/sendMessage/);
});

test("a timeout is returned as an error", async () => {
  mockFetch(() => {
    throw new DOMException("Signal timed out.", "TimeoutError");
  });
  const res = await sendTelegramMessage({ token: TOKEN, chatId: "1", text: "t" });
  assert.equal(res.ok, false);
  assert.equal(res.error?.name, "TimeoutError");
});
