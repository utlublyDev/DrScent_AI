/** Provider-agnostic LLM contract. The agent layer depends on this, never on a vendor. */

export type LlmRole = 'system' | 'user' | 'assistant';

export interface LlmMessage {
  role: LlmRole;
  content: string;
}

export interface LlmCompletionOptions {
  model?: string;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
}

export interface LlmUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface LlmResult {
  text: string;
  model: string;
  usage: LlmUsage;
  latencyMs: number;
  finishReason: string | null;
}

export class LlmError extends Error {
  constructor(
    message: string,
    readonly code: 'LLM_UNREACHABLE' | 'LLM_AUTH' | 'LLM_RATE_LIMITED' | 'LLM_BAD_REQUEST' | 'LLM_EMPTY',
    readonly retryable: boolean,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'LlmError';
  }
}

export interface LlmClientConfig {
  baseUrl: string;
  apiKey?: string;
  defaultModel: string;
  timeoutMs?: number;
  maxRetries?: number;
  /**
   * Ask a reasoning model to skip its hidden chain-of-thought.
   *
   * `deepseek-v4.1-flash:cloud` spends 90-120 extra completion tokens "thinking"
   * before it answers anything (measured: 118 tokens vs 30 with `none`, same JSON).
   * On a customer-service reply that is pure latency and cost - there is nothing to
   * reason about in a greeting. `undefined` leaves the model's own default alone.
   */
  reasoningEffort?: 'none' | 'low' | 'medium' | 'high';
  /** Hard cap on completion tokens; a runaway chain must not become a 20s reply. */
  maxOutputTokens?: number;
}

export interface LlmClient {
  readonly provider: string;
  readonly defaultModel: string;
  complete(messages: LlmMessage[], options?: LlmCompletionOptions): Promise<LlmResult>;
}
