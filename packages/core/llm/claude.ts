// Claude (Anthropic) provider. Needs the ANTHROPIC_API_KEY function secret;
// CLAUDE_MODEL optionally overrides the default model.
//
// Requests use the beta Messages endpoint with server-side fallbacks
// ("default"): if the primary model is overloaded or declines, Anthropic
// retries on its default fallback model inside the same request.
import Anthropic from "npm:@anthropic-ai/sdk@1.18.0";
import { LlmRefusalError } from "./types.ts";
import type { LlmOptions, LlmProvider, LlmTool, LlmToolCall } from "./types.ts";

const FALLBACK_BETA = "server-side-fallback-2026-07-01";

let client: Anthropic | null = null;

function model(): string {
  return Deno.env.get("CLAUDE_MODEL") || "claude-opus-5-5";
}

function getClient(): Anthropic {
  if (client) return client;
  const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not set");
  client = new Anthropic({ apiKey });
  return client;
}

async function create(params: Record<string, unknown>): Promise<any> {
  const res: any = await getClient().beta.messages.create({
    model: model(),
    betas: [FALLBACK_BETA],
    fallbacks: "default",
    ...params,
  } as any);
  if (res.stop_reason === "refusal") {
    // stop_details is informational and may be null; branch on stop_reason only.
    throw new LlmRefusalError("Claude", res.stop_details?.category ?? null);
  }
  return res;
}

function joinText(content: any[]): string {
  return content.filter((b) => b.type === "text").map((b) => b.text).join("").trim();
}

function system(opts: LlmOptions) {
  return opts.system ? { system: opts.system } : {};
}

export const claudeProvider: LlmProvider = {
  id: "claude",
  displayName: "Anthropic (Claude)",
  billingUrl: "https://platform.claude.com/settings/billing",
  model,

  hasKey: () => Boolean(Deno.env.get("ANTHROPIC_API_KEY")),

  async text(opts: LlmOptions): Promise<string> {
    const res = await create({
      max_tokens: opts.maxTokens ?? 4096,
      ...system(opts),
      output_config: { effort: opts.effort ?? "low" },
      messages: [{ role: "user", content: opts.prompt }],
    });
    return joinText(res.content);
  },

  async json<T>(opts: LlmOptions & { schema: Record<string, unknown> }): Promise<T> {
    const res = await create({
      max_tokens: opts.maxTokens ?? 4096,
      ...system(opts),
      output_config: {
        effort: opts.effort ?? "low",
        format: { type: "json_schema", schema: opts.schema },
      },
      messages: [{ role: "user", content: opts.prompt }],
    });
    if (res.stop_reason === "max_tokens") throw new Error("Claude response was cut off at max_tokens");
    return JSON.parse(joinText(res.content)) as T;
  },

  async toolDecision(opts: LlmOptions & { tools: LlmTool[] }): Promise<LlmToolCall | null> {
    const names = opts.tools.map((t) => t.name).join(" or ");
    const res = await create({
      max_tokens: opts.maxTokens ?? 16000,
      ...system(opts),
      output_config: { effort: opts.effort ?? "medium" },
      tools: opts.tools,
      tool_choice: { type: "auto", disable_parallel_tool_use: true },
      messages: [{ role: "user", content: `${opts.prompt}\n\nRespond by calling exactly one tool: ${names}.` }],
    });
    const block = res.content.find((b: any) => b.type === "tool_use");
    return block ? { name: block.name, input: block.input ?? {} } : null;
  },

  isCreditError(err: unknown): boolean {
    const e = err as any;
    if (!e) return false;
    if (e.status === 402) return true;
    const type = e.error?.error?.type ?? e.error?.type ?? e.type;
    return type === "billing_error" || /credit balance|billing_error/i.test(String(e.message ?? ""));
  },
};
