import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { sendLongTelegramMessage, sendTelegramMessage, splitTelegramText, telegramPayload, TELEGRAM_TIMEOUT_MS } from "./telegram.ts";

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

test("splitTelegramText keeps short text whole and breaks long text at paragraphs", () => {
  assert.deepEqual(splitTelegramText("hello"), ["hello"]);
  const para = "x".repeat(30);
  const text = [para, para, para, para].join("\n\n");
  const parts = splitTelegramText(text, 70);
  assert.ok(parts.every((p) => p.length <= 70));
  assert.equal(parts.join("\n\n"), text);
  assert.equal(parts.length, 2);
});

test("splitTelegramText cuts a single over-long word when it has to", () => {
  const parts = splitTelegramText("y".repeat(25), 10);
  assert.deepEqual(parts.map((p) => p.length), [10, 10, 5]);
});

test("sendLongTelegramMessage sends every part and numbers them", async () => {
  const calls = mockFetch(() => new Response('{"ok":true}', { status: 200 }));
  const text = Array.from({ length: 3 }, (_, i) => `${i}`.repeat(3000)).join("\n\n");
  const res = await sendLongTelegramMessage({ token: TOKEN, chatId: "42", text, parseMode: "Markdown" });
  assert.deepEqual(res, { ok: true, parts: 3, delivered: 3, plainFallbacks: 0 });
  assert.equal(calls.length, 3);
  const sent = calls.map((c) => JSON.parse(String(c.init.body)));
  assert.ok(sent.every((b) => b.text.length <= 4096));
  assert.match(sent[2].text, /\(3\/3\)$/);
});

test("sendLongTelegramMessage resends a part as plain text when its formatting is refused", async () => {
  const calls = mockFetch(() => {
    const n = calls.length;
    return n === 1
      ? new Response('{"ok":false,"description":"Bad Request: can\'t parse entities"}', { status: 400 })
      : new Response('{"ok":true}', { status: 200 });
  });
  const res = await sendLongTelegramMessage({ token: TOKEN, chatId: "42", text: "*broken", parseMode: "Markdown" });
  assert.deepEqual(res, { ok: true, parts: 1, delivered: 1, plainFallbacks: 1 });
  assert.equal(calls.length, 2);
  assert.equal(JSON.parse(String(calls[1].init.body)).parse_mode, undefined);
});

test("sendLongTelegramMessage reports a part that fails for good", async () => {
  mockFetch(() => new Response('{"ok":false,"description":"Forbidden: bot was blocked"}', { status: 403 }));
  const res = await sendLongTelegramMessage({ token: TOKEN, chatId: "42", text: "hi", parseMode: "HTML" });
  assert.equal(res.ok, false);
  assert.equal(res.delivered, 0);
  assert.match(res.firstError ?? "", /403: Forbidden: bot was blocked/);
});
