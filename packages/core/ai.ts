import OpenAI from "npm:openai@7.4.0";

/** Single default model for every agent. Override per deployment with the OPENAI_MODEL secret. */
export const DEFAULT_OPENAI_MODEL = "gpt-6-astra";

/** Upper bound for one LLM request. Keeps an agent run from hanging on a stalled upstream. */
export const OPENAI_TIMEOUT_MS = 90_000;
export const OPENAI_MAX_RETRIES = 1;

function readEnv(name: string): string | undefined {
  try {
    const _Deno = (globalThis as any).Deno;
    if (_Deno?.env?.get) return _Deno.env.get(name) ?? undefined;
  } catch {
    // env access not permitted
  }
  try {
    const _process = (globalThis as any).process;
    return _process?.env?.[name];
  } catch {
    return undefined;
  }
}

export function getModelName(): string {
  return readEnv("OPENAI_MODEL") || DEFAULT_OPENAI_MODEL;
}

/** True for reasoning-style models that take max_completion_tokens and reject temperature. */
export function isReasoningModel(model: string = getModelName()): boolean {
  return model.includes("astra") || model.startsWith("o") || model.includes("gpt-5") || model.includes("gpt-6");
}

/**
 * OpenAI (or Azure OpenAI) client with a bounded timeout and a single retry.
 * Throws when neither OPENAI_API_KEY nor AZURE_OPENAI_API_KEY is configured.
 */
export function createOpenAIClient(): OpenAI {
  const openaiKey = readEnv("OPENAI_API_KEY");
  const azureKey = readEnv("AZURE_OPENAI_API_KEY");
  if (openaiKey) {
    return new OpenAI({ apiKey: openaiKey, timeout: OPENAI_TIMEOUT_MS, maxRetries: OPENAI_MAX_RETRIES });
  }
  if (azureKey) {
    return new OpenAI({
      apiKey: azureKey,
      baseURL: `${readEnv("AZURE_OPENAI_ENDPOINT")}/openai/deployments/${readEnv("AZURE_OPENAI_DEPLOYMENT")}`,
      defaultQuery: { "api-version": readEnv("AZURE_OPENAI_API_VERSION") || "2023-07-01-preview" },
      defaultHeaders: { "api-key": azureKey },
      timeout: OPENAI_TIMEOUT_MS,
      maxRetries: OPENAI_MAX_RETRIES,
    });
  }
  throw new Error("No OpenAI or Azure OpenAI keys found");
}
