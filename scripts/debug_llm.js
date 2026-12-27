// Debug: what URL and headers is the AI client actually producing?
const path = require('node:path');
const dotenv = require('dotenv');
dotenv.config({ path: path.resolve(__dirname, '../.env'), quiet: true });

const base = (process.env.OLLAMA_BASE_URL || '').replace(/\/+$/, '');
const key = process.env.OLLAMA_API_KEY || '';
console.log('OLLAMA_BASE_URL :', JSON.stringify(process.env.OLLAMA_BASE_URL));
console.log('base after strip:', JSON.stringify(base));
console.log('key length      :', key.length, '| first 6:', key.slice(0, 6));
console.log('LLM_MODEL       :', process.env.LLM_MODEL);
console.log('request URL     :', `${base}/chat/completions`);

async function tryFetch(withAuth) {
  const headers = { 'Content-Type': 'application/json' };
  if (withAuth) headers.Authorization = `Bearer ${key}`;
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: process.env.LLM_MODEL,
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 8,
      stream: false,
    }),
  });
  const text = await res.text();
  console.log(`auth=${withAuth} -> ${res.status} ${text.slice(0, 120).replace(/\n/g, ' ')}`);
}

(async () => {
  await tryFetch(true);
  await tryFetch(false);
})();
