import { z } from 'zod';

/**
 * Single source of truth for environment configuration.
 * The process refuses to start when this validation fails - never run with
 * half-configured secrets.
 */
/**
 * `z.coerce.boolean()` is a trap: Boolean('false') === true, so an env var written as
 * "false" silently enables the feature. This parses the common spellings explicitly.
 */
const boolEnv = (defaultValue: boolean) =>
  z.preprocess((value) => {
    if (value === undefined || value === null || value === '') return defaultValue;
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
    return Boolean(value);
  }, z.boolean());

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  API_HOST: z.string().default('127.0.0.1'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(9200),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  REDIS_URL: z.string().min(1, 'REDIS_URL is required'),
  QDRANT_URL: z.string().url().default('http://127.0.0.1:6335'),

  /**
   * Phase 16 - RAG knowledge layer (see docs/PHASE16-RAG-KNOWLEDGE-TASK.md).
   * Defaults run entirely on the local stack: Qdrant on :6335 and the local Ollama
   * embedding model (768-d). Every value is overridable; no key is required locally.
   * EMBEDDING_BASE_URL is deliberately NOT derived from OLLAMA_BASE_URL: that one may point
   * at the hosted chat endpoint, which serves no embedding model.
   */
  KNOWLEDGE_ENABLED: boolEnv(true),
  EMBEDDING_PROVIDER: z.enum(['ollama', 'openai', 'gemini', 'custom']).default('ollama'),
  EMBEDDING_BASE_URL: z.string().url().optional(),
  EMBEDDING_MODEL: z.string().default('embeddinggemma-2:740m'),
  EMBEDDING_API_KEY: z.string().optional(),
  EMBEDDING_DIM: z.coerce.number().int().min(8).max(8192).default(768),
  KNOWLEDGE_COLLECTION_PREFIX: z.string().min(1).default('drscent_knowledge_'),
  /** Top-k chunks handed to the answer (Phase 16 brief: top-k 5). */
  KNOWLEDGE_TOP_K: z.coerce.number().int().min(1).max(20).default(5),
  /** Dense / keyword candidates fetched before fusion. */
  KNOWLEDGE_CANDIDATES: z.coerce.number().int().min(5).max(100).default(20),
  /** Dense similarity floor (cosine). Below this (and without a strong keyword hit) = no facts. */
  KNOWLEDGE_MIN_SCORE: z.coerce.number().min(0).max(1).default(0.7),

  /** Key required on /api/v1/tenants (platform administration). */
  ADMIN_API_KEY: z.string().min(16, 'ADMIN_API_KEY must be at least 16 chars'),

  /** WhatsApp provider (Phase 2) */
  WHATSAPP_PROVIDER: z.enum(['WAHA', 'META_CLOUD']).default('WAHA'),
  WAHA_BASE_URL: z.string().url().default('http://127.0.0.1:3010'),
  WAHA_API_KEY: z.string().min(8, 'WAHA_API_KEY is required when WHATSAPP_PROVIDER=WAHA'),
  /** HMAC key registered on the WAHA webhook; webhooks are rejected without it. */
  WAHA_WEBHOOK_SECRET: z.string().min(16, 'WAHA_WEBHOOK_SECRET must be at least 16 chars'),
  /** URL WAHA should call. From inside the container the host is host.docker.internal. */
  WAHA_WEBHOOK_URL: z.string().url().default('http://host.docker.internal:9200/api/v1/webhooks/waha'),
  /** Tenant that unbound WAHA sessions are attached to (single-tenant Phase 2 default). */
  WAHA_DEFAULT_TENANT_SLUG: z.string().min(1).default('dr-scent-dev'),
  /** Max webhook events per session per minute. */
  WAHA_WEBHOOK_RATE_LIMIT: z.coerce.number().int().min(1).default(120),

  /** Langfuse tracing (Phase 9). */
  LANGFUSE_HOST: z.string().url().optional(),
  LANGFUSE_PUBLIC_KEY: z.string().optional(),
  LANGFUSE_SECRET_KEY: z.string().optional(),

  /** LLM provider selection (Phase 4). */
  LLM_PROVIDER: z.enum(['openai', 'gemini', 'anthropic', 'ollama']).default('openai'),
  LLM_MODEL: z.string().default('gpt-4.1-mini'),
  OPENAI_API_KEY: z.string().optional(),
  GOOGLE_API_KEY: z.string().optional(),
  ANTHROPIC_API_KEY: z.string().optional(),
  OLLAMA_BASE_URL: z.string().url().optional(),
  /** Required when OLLAMA_BASE_URL points at a hosted (non-local) endpoint. */
  OLLAMA_API_KEY: z.string().optional(),

  /**
   * A reasoning model thinks before every answer - 90-120 hidden tokens per call on
   * deepseek-v4.1-flash:cloud (measured). `none` answers directly: same JSON, ~4x
   * fewer completion tokens, lower latency. Unset leaves the model's default alone.
   */
  LLM_REASONING_EFFORT: z.enum(['none', 'low', 'medium', 'high']).optional(),
  /** Hard cap on completion tokens per call - a runaway chain cannot become a 20s reply. */
  LLM_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(64).max(4096).default(512),

  /** Phase 4: may the AI reply to customers on its own? Off until explicitly enabled. */
  AGENT_AUTO_REPLY_ENABLED: boolEnv(false),
  AGENT_CONFIDENCE_THRESHOLD: z.coerce.number().min(0).max(1).default(0.55),
  AGENT_MAX_HISTORY: z.coerce.number().int().min(2).max(50).default(12),
  /**
   * Show a "typing..." bubble while the agent composes. Needs an engine that supports
   * chat presence (WAHA WEBJS answers 501; NOWEB implements it). Harmless elsewhere:
   * an unsupported engine is detected once and then skipped.
   */
  AGENT_TYPING_INDICATOR: boolEnv(true),
  /**
   * Human pacing (compliance rule 4): the "typing..." bubble is held for a delay scaled
   * to the reply length, with randomness, and cleared BEFORE the message is sent.
   */
  WHATSAPP_TYPING_MIN_MS: z.coerce.number().int().min(0).max(30_000).default(800),
  WHATSAPP_TYPING_MAX_MS: z.coerce.number().int().min(0).max(60_000).default(7000),
  WHATSAPP_TYPING_CHARS_PER_SECOND: z.coerce.number().min(1).max(200).default(20),
  WHATSAPP_TYPING_JITTER: z.coerce.number().min(0).max(1).default(0.3),
  /**
   * Outbound caps (compliance rule 4): per contact per hour, globally per minute, and a
   * pause after every batch. Quiet hours use the tenant's timezone; a direct reply to an
   * inbound message within WHATSAPP_REPLY_WINDOW_SECONDS is still allowed.
   */
  WHATSAPP_MAX_PER_CONTACT_PER_HOUR: z.coerce.number().int().min(1).max(1000).default(6),
  WHATSAPP_MAX_GLOBAL_PER_MINUTE: z.coerce.number().int().min(1).max(1000).default(10),
  WHATSAPP_QUIET_HOURS_ENABLED: boolEnv(true),
  WHATSAPP_QUIET_HOURS_START_HOUR: z.coerce.number().int().min(0).max(23).default(23),
  WHATSAPP_QUIET_HOURS_END_HOUR: z.coerce.number().int().min(0).max(23).default(7),
  WHATSAPP_REPLY_WINDOW_SECONDS: z.coerce.number().int().min(0).max(86_400).default(180),
  WHATSAPP_BATCH_SIZE: z.coerce.number().int().min(1).max(10_000).default(10),
  WHATSAPP_BATCH_PAUSE_SECONDS: z.coerce.number().int().min(0).max(3600).default(30),
  /**
   * Restriction policy (WAHA docs: Reachout Timelock 463 / Message Capping 475). Outbound
   * pauses until the provider-reported end time; these are the fallbacks when WhatsApp
   * gives no end time. The session is never restarted, logged out or re-paired.
   */
  WHATSAPP_RESTRICTION_PAUSE_MINUTES: z.coerce.number().int().min(1).max(10_080).default(60),
  WHATSAPP_CAPPING_PAUSE_MINUTES: z.coerce.number().int().min(1).max(20_160).default(360),
  WHATSAPP_RESTRICTION_POLL_SECONDS: z.coerce.number().int().min(0).max(3600).default(60),
  /**
   * How often to refresh the account's "online" presence. WhatsApp expires presence
   * when the linked device goes idle, so it is a heartbeat, not a one-off. 0 disables.
   */
  WHATSAPP_PRESENCE_HEARTBEAT_SECONDS: z.coerce.number().int().min(0).max(3600).default(45),

  /**
   * Commerce (Medusa v2) - the source of truth for products, prices, stock and orders.
   * Read-only: the agent gets a scoped **secret** API key, never the publishable one.
   * Leave unset and every product/order question escalates, as before.
   */
  MEDUSA_BASE_URL: z.string().url().optional(),
  MEDUSA_SECRET_KEY: z.string().min(8).optional(),
  /** Sell currency used when quoting prices (Dr. Scent UAE = AED). */
  MEDUSA_CURRENCY: z.string().length(3).default('aed'),
  /** Public storefront base URL, used to link a product the agent recommends. */
  STOREFRONT_URL: z.string().url().optional(),
  // Comma-separated product handles. Only consulted when Medusa has no best-seller collection
  // and no order history to rank - see docs/PHASE14-REPORT.md (Fix A).
  BEST_SELLER_HANDLES: z.string().default(''),

  /**
   * Outbound email for OTP delivery. Without SMTP_HOST the platform falls back to the
   * local dev catcher (Mailpit on 127.0.0.1:1025) and says so loudly at boot.
   */
  SMTP_HOST: z.string().optional(),
  /** 587 = STARTTLS (secure:false), 465 = implicit TLS (secure:true). */
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  /** Force implicit TLS. Defaults to true only when SMTP_PORT is 465. */
  SMTP_SECURE: boolEnv(false),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  MAIL_FROM: z.string().optional(),

  /** Email OTP policy. */
  OTP_VALIDITY_MINUTES: z.coerce.number().int().min(1).max(60).default(10),
  OTP_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),
  OTP_RESEND_COOLDOWN_SECONDS: z.coerce.number().int().min(0).max(3600).default(60),

  /**
   * Voice + image handling. STT runs on a local whisper.cpp server (model resident, Metal),
   * so it needs no API key and stays on this machine. TTS uses the macOS voices.
   */
  WHISPER_URL: z.string().url().default('http://127.0.0.1:8181/inference'),
  MEDIA_UNDERSTANDING_ENABLED: boolEnv(true),
  /** Reply with a voice note when the customer sent one (mirroring keeps the chat natural). */
  AGENT_VOICE_REPLY: z.enum(['mirror', 'always', 'never']).default('mirror'),
  /**
   * `edge` = Microsoft Edge neural voices (free, no key, human-sounding, Arabic + English).
   * `say` = the built-in macOS voice (instant, but robotic in Arabic).
   */
  TTS_ENGINE: z.enum(['gemini', 'elevenlabs', 'edge', 'say']).default('edge'),
  /** Interpreter that has the `edge-tts` package - not necessarily the one on PATH. */
  EDGE_TTS_PYTHON: z.string().default('/usr/bin/python3'),
  TTS_VOICE_AR: z.string().default('ar-AE-FatimaNeural'),
  TTS_VOICE_EN: z.string().default('en-US-AvaMultilingualNeural'),

  /** ElevenLabs - the natural Arabic voice. Key stays in .env; voice ids come from the library. */
  ELEVENLABS_API_KEY: z.string().min(8).optional(),
  ELEVENLABS_MODEL: z.string().default('eleven_multilingual_v2'),
  ELEVENLABS_VOICE_ID_AR: z.string().optional(),
  ELEVENLABS_VOICE_ID_EN: z.string().optional(),

  /**
   * Gemini TTS (Google AI Studio): free tier, no card, and it genuinely speaks Arabic -
   * Standard and Egyptian are both supported. Same GOOGLE_API_KEY as the rest of Google.
   */
  // Measured: the 3.8 flash TTS family ends an utterance at full amplitude (no release), which
  // is audible as a chopped last syllable. 3.1-flash-tts-preview decays to silence naturally.
  GEMINI_TTS_MODEL: z.string().default('gemini-3.1-flash-tts-preview'),
  GEMINI_TTS_VOICE_AR: z.string().default('Aoede'),
  GEMINI_TTS_VOICE_EN: z.string().default('Kore'),

  CORS_ORIGINS: z.string().default(''),

  /**
   * Phase 12 - the website channel. The widget is public, so these knobs are the whole
   * security surface: which tenant it lands in, how long a session lives, whether the same
   * agent may answer, how fast a visitor may talk, and which origins may call at all.
   */
  /** Tenant the public widget attaches to. Defaults to WAHA_DEFAULT_TENANT_SLUG (one storefront, one tenant). */
  WEBCHAT_TENANT_SLUG: z.string().min(1).optional(),
  WEBCHAT_SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(24),
  /** The web channel answers by default: a chat widget that stays silent is a broken widget. */
  WEBCHAT_AUTO_REPLY_ENABLED: boolEnv(true),
  /** Visitor messages per minute per session. */
  WEBCHAT_MESSAGE_RATE_LIMIT: z.coerce.number().int().min(1).default(30),
  /** New sessions per hour per IP - stops a script from minting anonymous customers. */
  WEBCHAT_SESSION_RATE_LIMIT: z.coerce.number().int().min(1).default(60),
  /**
   * Browser origins allowed to call /api/v1/webchat. Empty = the local storefront
   * (http://localhost:3100 and http://127.0.0.1:3100). Requests with no Origin header
   * (curl, the verify scripts) are allowed: there is no browser to protect there.
   */
  WEBCHAT_ALLOWED_ORIGINS: z.string().default(''),
})
  // A hosted LLM without a key fails at the first customer message - catch it at boot.
  .superRefine((env, ctx) => {
    if (env.LLM_PROVIDER !== 'ollama') return;
    const url = env.OLLAMA_BASE_URL ?? '';
    const isLocal = /localhost|127\.0\.0\.1|host\.docker\.internal/.test(url);
    if (url && !isLocal && !env.OLLAMA_API_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['OLLAMA_API_KEY'],
        message: 'OLLAMA_API_KEY is required for a hosted OLLAMA_BASE_URL',
      });
    }
  });

export type Env = z.infer<typeof envSchema>;

export function validateEnv(raw: Record<string, unknown>): Env {
  const parsed = envSchema.safeParse(raw);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration -> ${details}`);
  }
  return parsed.data;
}
