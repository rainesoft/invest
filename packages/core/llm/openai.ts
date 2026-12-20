// OpenAI provider (Chat Completions API). Uses OPENAI_API_KEY, or Azure
// OpenAI when AZURE_OPENAI_API_KEY + AZURE_OPENAI_ENDPOINT +
// AZURE_OPENAI_DEPLOYMENT are set and OPENAI_API_KEY is not.
// OPENAI_MODEL optionally overrides the default model.
import { LlmRefusalError } from "./types.ts";
import type { Effort, LlmOptions, LlmProvider, LlmTool, LlmToolCall } from "./types.ts";

function model(): string {
  return Deno.env.get("OPENAI_MODEL") || "gpt-6-astra";
}

function isReasoningModel(m: string): boolean {
  return m.includes("astra") || /^o\d/.test(m) || m.includes("gpt-5") || m.includes("gpt-6");
}

function endpoint(): { url: string; headers: Record<string, string> } {
  const openaiKey = Deno.env.get("OPENAI_API_KEY");
  if (openaiKey) {
    return {
      url: "https://api.openai.com/v1/chat/completions",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${openaiKey}` },
    };
  }
  const azureKey = Deno.env.get("AZURE_OPENAI_API_KEY");
  const azureEndpoint = Deno.env.get("AZURE_OPENAI_ENDPOINT");
  const deployment = Deno.env.get("AZURE_OPENAI_DEPLOYMENT");
  if (azureKey && azureEndpoint && deployment) {
    const version = Deno.env.get("AZURE_OPENAI_API_VERSION") || "2024-10-21";
    return {
      url: `${azureEndpoint}/openai/deployments/${deployment}/chat/completions?api-version=${version}`,
      headers: { "Content-Type": "application/json", "api-key": azureKey },
    };
  }
  throw new Error("No OPENAI_API_KEY or Azure OpenAI configuration found");
}

/** Error carrying the OpenAI error body, so callers can classify it. */
class OpenAIError extends Error {
  constructor(public status: number, public error: any) {
    super(`OpenAI API error ${status}: ${error?.message ?? JSON.stringify(error)}`);
    this.name = "OpenAIError";
  }
}

function reasoningEffort(effort: Effort): string {
  return effort === "xhigh" || effort === "max" ? "high" : effort;
}

/**
 * Chat Completions does not accept function tools together with
 * reasoning_effort on reasoning models, so tool calls on api.openai.com go
 * through the Responses API instead. Azure keeps Chat Completions without
 * reasoning effort.
 */
async function responsesToolCall(opts: LlmOptions & { tools: LlmTool[] }, defaultEffort: Effort, defaultMax: number): Promise<LlmToolCall | null> {
  const key = Deno.env.get("OPENAI_API_KEY")!;
  const body: Record<string, unknown> = {
    model: model(),
    input: opts.prompt,
    tools: opts.tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.input_schema })),
    tool_choice: "required",
    parallel_tool_calls: false,
    max_output_tokens: opts.maxTokens ?? defaultMax,
    reasoning: { effort: reasoningEffort(opts.effort ?? defaultEffort) },
  };
  if (opts.system) body.instructions = opts.system;

  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch("https://api.openai.com/v1/responses", {
        signal: AbortSignal.timeout(120_000),
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.error) {
        const err = new OpenAIError(res.status, data.error ?? data);
        const retryable = res.status === 429 && !isQuota(err) || res.status >= 500;
        if (!retryable) throw err;
        lastErr = err;
      } else {
        const items: any[] = Array.isArray(data.output) ? data.output : [];
        const call = items.find((i) => i.type === "function_call");
        if (call) return { name: call.name, input: JSON.parse(call.arguments || "{}") };
        const refused = items.some((i) => i.type === "message" && (i.content ?? []).some((c: any) => c.type === "refusal"));
        if (refused) throw new LlmRefusalError("OpenAI");
        return null;
      }
    } catch (err) {
      if (err instanceof OpenAIError || err instanceof LlmRefusalError) throw err;
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
  }
  throw lastErr;
}

async function chat(opts: LlmOptions, extra: Record<string, unknown>, defaultEffort: Effort, defaultMax: number) {
  const m = model();
  const messages: any[] = [];
  if (opts.system) messages.push({ role: "system", content: opts.system });
  messages.push({ role: "user", content: opts.prompt });

  const body: Record<string, unknown> = { model: m, messages, ...extra };
  if (isReasoningModel(m)) {
    body.max_completion_tokens = opts.maxTokens ?? defaultMax;
    // Tools and reasoning_effort cannot be combined on Chat Completions.
    if (!("tools" in extra)) body.reasoning_effort = reasoningEffort(opts.effort ?? defaultEffort);
  } else {
    body.max_tokens = opts.maxTokens ?? defaultMax;
    body.temperature = 0;
  }

  const { url, headers } = endpoint();
  // Retry transient failures (429 / 5xx / network) like the SDKs do.
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(120_000), method: "POST", headers, body: JSON.stringify(body) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.error) {
        const err = new OpenAIError(res.status, data.error ?? data);
        const retryable = res.status === 429 && !isQuota(err) || res.status >= 500;
        if (!retryable) throw err;
        lastErr = err;
      } else {
        const msg = data.choices?.[0]?.message;
        if (!msg) throw new Error(`Invalid OpenAI response: ${JSON.stringify(data).slice(0, 300)}`);
        if (msg.refusal) throw new LlmRefusalError("OpenAI");
        return msg;
      }
    } catch (err) {
      if (err instanceof OpenAIError || err instanceof LlmRefusalError) throw err;
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
  }
  throw lastErr;
}

function isQuota(err: unknown): boolean {
  const e = err as any;
  const s = JSON.stringify(e?.error ?? {}) + String(e?.message ?? "");
  return /insufficient_quota|credit_balance_exhausted|no credits remaining/i.test(s);
}

export const openaiProvider: LlmProvider = {
  id: "openai",
  displayName: "OpenAI",
  billingUrl: "https://platform.openai.com/settings/organization/billing",
  model,

  hasKey: () =>
    Boolean(Deno.env.get("OPENAI_API_KEY")) ||
    Boolean(Deno.env.get("AZURE_OPENAI_API_KEY") && Deno.env.get("AZURE_OPENAI_ENDPOINT")),

  async text(opts: LlmOptions): Promise<string> {
    const msg = await chat(opts, {}, "low", 4096);
    return String(msg.content ?? "").trim();
  },

  async json<T>(opts: LlmOptions & { schema: Record<string, unknown> }): Promise<T> {
    const msg = await chat(opts, {
      response_format: {
        type: "json_schema",
        json_schema: { name: "response", schema: opts.schema, strict: true },
      },
    }, "low", 4096);
    return JSON.parse(String(msg.content ?? "")) as T;
  },

  async toolDecision(opts: LlmOptions & { tools: LlmTool[] }): Promise<LlmToolCall | null> {
    if (Deno.env.get("OPENAI_API_KEY") && isReasoningModel(model())) {
      return responsesToolCall(opts, "medium", 16000);
    }
    const msg = await chat(opts, {
      tools: opts.tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.input_schema },
      })),
      tool_choice: "required",
      parallel_tool_calls: false,
    }, "medium", 16000);
    const call = msg.tool_calls?.[0];
    if (!call) return null;
    return { name: call.function.name, input: JSON.parse(call.function.arguments || "{}") };
  },

  isCreditError: isQuota,
};
