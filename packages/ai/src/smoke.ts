/**
 * Live smoke test for the configured LLM.
 *   npm run smoke --workspace @drscent/ai
 * Prints the answer, model, token usage and latency; exits non-zero on failure.
 */
import path from 'node:path';
import dotenv from 'dotenv';
import { OpenAiCompatibleClient } from './llm';

dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

async function main(): Promise<void> {
  const baseUrl = process.env.OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434/v1';
  const apiKey = process.env.OLLAMA_API_KEY;
  const model = process.env.LLM_MODEL ?? 'llama3.1';

  const client = new OpenAiCompatibleClient({ baseUrl, apiKey, defaultModel: model }, 'ollama');

  const result = await client.complete(
    [
      {
        role: 'system',
        content:
          'You are a customer-service agent for Dr. Scent, a perfume retailer in the UAE. ' +
          'Answer in the customer language, briefly, and never invent prices, stock or delivery times.',
      },
      { role: 'user', content: 'مرحبا، هل عندكم عطور خشبية؟' },
    ],
    { temperature: 0.2, maxTokens: 160 },
  );

  console.log('endpoint :', baseUrl);
  console.log('model    :', result.model);
  console.log('latency  :', `${result.latencyMs} ms`);
  console.log('tokens   :', JSON.stringify(result.usage));
  console.log('finish   :', result.finishReason);
  console.log('answer   :\n' + result.text);
}

main().catch((err: unknown) => {
  console.error('smoke failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
