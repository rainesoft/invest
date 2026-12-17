// LLM entry point for every RaineInvest agent.
//
// Pick the provider with the AI_PROVIDER function secret:
//   AI_PROVIDER=claude  (default) -> ANTHROPIC_API_KEY, optional CLAUDE_MODEL
//   AI_PROVIDER=openai            -> OPENAI_API_KEY (or Azure OpenAI vars), optional OPENAI_MODEL
//
// Agents call llmText / llmJson / llmToolDecision and never talk to a
// provider SDK directly, so switching providers is a secret change, not a
// code change.
//
// Refusal fallback: if the selected provider declines a request
// (LlmRefusalError) and the other provider has a key, the same request is
// retried once on the other provider. Set LLM_REFUSAL_FALLBACK=off to disable.
import { claudeProvider } from "./claude.ts";
import { openaiProvider } from "./openai.ts";
import { LlmRefusalError } from "./types.ts";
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

/** The provider that is not selected, used only for refusal fallback. */
function otherProvider(primary: LlmProvider): LlmProvider {
  return primary.id === "claude" ? openaiProvider : claudeProvider;
}

async function withRefusalFallback<T>(call: (p: LlmProvider) => Promise<T>): Promise<T> {
  const primary = getLlmProvider();
  try {
    return await call(primary);
  } catch (err) {
    if (!(err instanceof LlmRefusalError)) throw err;
    const off = (Deno.env.get("LLM_REFUSAL_FALLBACK") || "").trim().toLowerCase() === "off";
    const fallback = otherProvider(primary);
    if (off || !fallback.hasKey()) throw err;
    console.warn(`[LLM] ${primary.displayName} declined the request; retrying once on ${fallback.displayName}`);
    return await call(fallback);
  }
}

/**
 * System prompt for trade-evaluation calls. It frames the request as analysis
 * for human review and makes rejecting a first-class outcome, so the model is
 * not pushed to produce a trade it does not believe in.
 */
export const EVALUATION_SYSTEM_PROMPT = [
  "You are a market analyst for RaineInvest, a trading research platform.",
  "You review pre-computed market data and decide whether it contains a trade setup with genuine confluence.",
  "Your output is a structured assessment that the platform's risk checks and its operators review before anything is executed.",
  "Rejecting is a normal and expected outcome: most market conditions do not offer a high-quality setup.",
  "Be calibrated and honest about confidence; never inflate a score to reach a tier.",
].join(" ");

export const hasLlmKey = (): boolean => getLlmProvider().hasKey();

export const llmText = (opts: LlmOptions): Promise<string> => withRefusalFallback((p) => p.text(opts));

export const llmJson = <T = any>(opts: LlmOptions & { schema: Record<string, unknown> }): Promise<T> =>
  withRefusalFallback((p) => p.json<T>(opts));

export const llmToolDecision = (opts: LlmOptions & { tools: LlmTool[] }): Promise<LlmToolCall | null> =>
  withRefusalFallback((p) => p.toolDecision(opts));

export const isLlmCreditError = (err: unknown): boolean => getLlmProvider().isCreditError(err);
