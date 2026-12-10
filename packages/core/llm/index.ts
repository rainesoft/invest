// LLM entry point for every RaineInvest agent.
//
// Pick the provider with the AI_PROVIDER function secret:
//   AI_PROVIDER=claude  (default) -> ANTHROPIC_API_KEY, optional CLAUDE_MODEL
//   AI_PROVIDER=openai            -> OPENAI_API_KEY (or Azure OpenAI vars), optional OPENAI_MODEL
//
// Agents call llmText / llmJson / llmToolDecision and never talk to a
// provider SDK directly, so switching providers is a secret change, not a
// code change.
import { claudeProvider } from "./claude.ts";
import { openaiProvider } from "./openai.ts";
import type { LlmOptions, LlmProvider, LlmTool, LlmToolCall } from "./types.ts";

export type { Effort, LlmOptions, LlmTool, LlmToolCall } from "./types.ts";
export { LlmRefusalError } from "./types.ts";

export function getLlmProvider(): LlmProvider {
  const choice = (Deno.env.get("AI_PROVIDER") || "claude").trim().toLowerCase();
  if (choice === "openai" || choice === "azure") return openaiProvider;
  if (choice !== "claude" && choice !== "anthropic") {
    console.warn(`[LLM] Unknown AI_PROVIDER "${choice}", using claude`);
  }
  return claudeProvider;
}

export const hasLlmKey = (): boolean => getLlmProvider().hasKey();

export const llmText = (opts: LlmOptions): Promise<string> => getLlmProvider().text(opts);

export const llmJson = <T = any>(opts: LlmOptions & { schema: Record<string, unknown> }): Promise<T> =>
  getLlmProvider().json<T>(opts);

export const llmToolDecision = (opts: LlmOptions & { tools: LlmTool[] }): Promise<LlmToolCall | null> =>
  getLlmProvider().toolDecision(opts);

export const isLlmCreditError = (err: unknown): boolean => getLlmProvider().isCreditError(err);
