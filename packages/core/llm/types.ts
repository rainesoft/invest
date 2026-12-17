// Provider-neutral LLM interface shared by the Claude and OpenAI providers.

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface LlmOptions {
  system?: string;
  prompt: string;
  maxTokens?: number;
  effort?: Effort;
}

export interface LlmTool {
  name: string;
  description: string;
  /** JSON Schema for the tool's arguments. */
  input_schema: Record<string, unknown>;
}

export interface LlmToolCall {
  name: string;
  input: any;
}

export interface LlmProvider {
  /** Short provider id: "claude" or "openai". */
  id: "claude" | "openai";
  /** Model the provider will call. */
  model(): string;
  /** True when the provider's API key is configured. */
  hasKey(): boolean;
  /** Plain-text completion. */
  text(opts: LlmOptions): Promise<string>;
  /** Structured output matching `schema` (additionalProperties: false on every object). */
  json<T = any>(opts: LlmOptions & { schema: Record<string, unknown> }): Promise<T>;
  /** Ask the model to call exactly one of `tools`; null when it calls none. */
  toolDecision(opts: LlmOptions & { tools: LlmTool[] }): Promise<LlmToolCall | null>;
  /** True when the error means the account is out of credits/quota. */
  isCreditError(err: unknown): boolean;
  /** Where to top up credits (used in SRE alerts). */
  billingUrl: string;
  /** Human name for alerts and logs. */
  displayName: string;
}

/** Thrown when the model declines a request. */
export class LlmRefusalError extends Error {
  /** Provider-reported refusal category when available (e.g. Claude's stop_details.category). */
  category: string | null;
  constructor(provider: string, category: string | null = null) {
    super(`${provider} declined this request (refusal${category ? `: ${category}` : ""})`);
    this.name = "LlmRefusalError";
    this.category = category;
  }
}
