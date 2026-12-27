import { LlmError, type LlmClient, type LlmClientConfig, type LlmCompletionOptions, type LlmMessage, type LlmResult } from './llm.types';

interface ChatCompletionResponse {
  model?: string;
  choices?: Array<{ message?: { content?: string | null }; finish_reason?: string | null }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  error?: { message?: string; type?: string };
}

/**
 * Works with any OpenAI-compatible /chat/completions endpoint: Ollama (local or
 * cloud), OpenAI, vLLM, LM Studio, OpenRouter...
 *
 * Retries only what is safe to retry (network, 429, 5xx) - never a 400/401, which
 * would just burn quota and hide a configuration mistake.
 */
export class OpenAiCompatibleClient implements LlmClient {
  readonly provider: string;
  readonly defaultModel: string;
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;

  constructor(config: LlmClientConfig, provider = 'openai-compatible') {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.apiKey = config.apiKey;
    this.defaultModel = config.defaultModel;
    this.timeoutMs = config.timeoutMs ?? 45_000;
    this.maxRetries = config.maxRetries ?? 2;
    this.provider = provider;
  }

  async complete(messages: LlmMessage[], options: LlmCompletionOptions = {}): Promise<LlmResult> {
    const model = options.model ?? this.defaultModel;
    const started = Date.now();
    let lastError: LlmError | null = null;

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      if (attempt > 0) await sleep(300 * 2 ** (attempt - 1));
      try {
        return await this.once(messages, model, options, started);
      } catch (err) {
        if (!(err instanceof LlmError) || !err.retryable) throw err;
        lastError = err;
      }
    }
    throw lastError ?? new LlmError('LLM call failed', 'LLM_UNREACHABLE', true);
  }

  private async once(
    messages: LlmMessage[],
    model: string,
    options: LlmCompletionOptions,
    started: number,
  ): Promise<LlmResult> {
    const body: Record<string, unknown> = {
      model,
      messages,
      temperature: options.temperature ?? 0.2,
      stream: false,
    };
    if (options.maxTokens) body.max_tokens = options.maxTokens;

    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(options.timeoutMs ?? this.timeoutMs),
      });
    } catch (err) {
      throw new LlmError(
        `LLM endpoint unreachable: ${err instanceof Error ? err.message : String(err)}`,
        'LLM_UNREACHABLE',
        true,
      );
    }

    const text = await response.text();
    let payload: ChatCompletionResponse | null = null;
    try {
      payload = text ? (JSON.parse(text) as ChatCompletionResponse) : null;
    } catch {
      payload = null;
    }

    if (!response.ok) {
      const message = payload?.error?.message ?? text.slice(0, 200) ?? response.statusText;
      const retryable = response.status === 429 || response.status >= 500;
      const code =
        response.status === 401 || response.status === 403
          ? 'LLM_AUTH'
          : response.status === 429
            ? 'LLM_RATE_LIMITED'
            : retryable
              ? 'LLM_UNREACHABLE'
              : 'LLM_BAD_REQUEST';
      throw new LlmError(`LLM ${response.status}: ${message}`, code, retryable, response.status);
    }

    const content = payload?.choices?.[0]?.message?.content ?? '';
    if (!content.trim()) {
      throw new LlmError('LLM returned an empty completion', 'LLM_EMPTY', true);
    }

    return {
      text: content.trim(),
      model: payload?.model ?? model,
      usage: {
        promptTokens: payload?.usage?.prompt_tokens ?? 0,
        completionTokens: payload?.usage?.completion_tokens ?? 0,
        totalTokens: payload?.usage?.total_tokens ?? 0,
      },
      latencyMs: Date.now() - started,
      finishReason: payload?.choices?.[0]?.finish_reason ?? null,
    };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
