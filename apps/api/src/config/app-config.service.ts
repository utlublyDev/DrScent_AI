import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from './env';

/** Typed, validated access to configuration. No raw process.env reads elsewhere. */
@Injectable()
export class AppConfig {
  constructor(private readonly config: ConfigService<Env, true>) {}

  get isProduction(): boolean {
    return this.config.get('NODE_ENV', { infer: true }) === 'production';
  }
  get env(): Env['NODE_ENV'] {
    return this.config.get('NODE_ENV', { infer: true });
  }
  get host(): string {
    return this.config.get('API_HOST', { infer: true });
  }
  get port(): number {
    return this.config.get('API_PORT', { infer: true });
  }
  get logLevel(): Env['LOG_LEVEL'] {
    return this.config.get('LOG_LEVEL', { infer: true });
  }
  get databaseUrl(): string {
    return this.config.get('DATABASE_URL', { infer: true });
  }
  get redisUrl(): string {
    return this.config.get('REDIS_URL', { infer: true });
  }
  get qdrantUrl(): string {
    return this.config.get('QDRANT_URL', { infer: true });
  }
  // ---- Phase 16: RAG knowledge layer ---------------------------------------
  get knowledgeEnabled(): boolean {
    return this.config.get('KNOWLEDGE_ENABLED', { infer: true });
  }
  get knowledgeTopK(): number {
    return this.config.get('KNOWLEDGE_TOP_K', { infer: true });
  }
  get knowledgeCandidates(): number {
    return this.config.get('KNOWLEDGE_CANDIDATES', { infer: true });
  }
  get knowledgeMinScore(): number {
    return this.config.get('KNOWLEDGE_MIN_SCORE', { infer: true });
  }
  get knowledgeCollectionPrefix(): string {
    return this.config.get('KNOWLEDGE_COLLECTION_PREFIX', { infer: true });
  }
  /** Provider-agnostic OpenAI-compatible embeddings endpoint (local Ollama by default). */
  get embeddingConnection(): { baseUrl: string; model: string; dim: number; apiKey?: string } {
    const provider = this.config.get('EMBEDDING_PROVIDER', { infer: true });
    const model = this.config.get('EMBEDDING_MODEL', { infer: true });
    const dim = this.config.get('EMBEDDING_DIM', { infer: true });
    const explicit = this.config.get('EMBEDDING_BASE_URL', { infer: true });
    const explicitKey = this.config.get('EMBEDDING_API_KEY', { infer: true });
    if (provider === 'openai') {
      const apiKey = explicitKey ?? this.config.get('OPENAI_API_KEY', { infer: true });
      return { baseUrl: explicit ?? 'https://api.openai.com/v1', model, dim, ...(apiKey ? { apiKey } : {}) };
    }
    if (provider === 'gemini') {
      const apiKey = explicitKey ?? this.config.get('GOOGLE_API_KEY', { infer: true });
      return { baseUrl: explicit ?? 'https://generativelanguage.googleapis.com/v1beta/openai', model, dim, ...(apiKey ? { apiKey } : {}) };
    }
    return { baseUrl: explicit ?? 'http://127.0.0.1:11434/v1', model, dim, ...(explicitKey ? { apiKey: explicitKey } : {}) };
  }
  get adminApiKey(): string {
    return this.config.get('ADMIN_API_KEY', { infer: true });
  }
  get whatsappProvider(): Env['WHATSAPP_PROVIDER'] {
    return this.config.get('WHATSAPP_PROVIDER', { infer: true });
  }
  get wahaBaseUrl(): string {
    return this.config.get('WAHA_BASE_URL', { infer: true });
  }
  get wahaApiKey(): string {
    return this.config.get('WAHA_API_KEY', { infer: true });
  }
  get wahaWebhookSecret(): string {
    return this.config.get('WAHA_WEBHOOK_SECRET', { infer: true });
  }
  get wahaWebhookUrl(): string {
    return this.config.get('WAHA_WEBHOOK_URL', { infer: true });
  }
  get wahaDefaultTenantSlug(): string {
    return this.config.get('WAHA_DEFAULT_TENANT_SLUG', { infer: true });
  }
  get webhookRateLimit(): number {
    return this.config.get('WAHA_WEBHOOK_RATE_LIMIT', { infer: true });
  }
  get llmProvider(): Env['LLM_PROVIDER'] {
    return this.config.get('LLM_PROVIDER', { infer: true });
  }
  get llmModel(): string {
    return this.config.get('LLM_MODEL', { infer: true });
  }
  /** Base URL + key for the selected provider; the AI package only needs this. */
  get llmConnection(): {
    baseUrl: string;
    apiKey?: string;
    defaultModel: string;
    reasoningEffort?: Env['LLM_REASONING_EFFORT'];
    maxOutputTokens: number;
  } {
    const provider = this.llmProvider;
    const defaultModel = this.llmModel;
    const tuning = {
      ...(this.config.get('LLM_REASONING_EFFORT', { infer: true })
        ? { reasoningEffort: this.config.get('LLM_REASONING_EFFORT', { infer: true }) }
        : {}),
      maxOutputTokens: this.config.get('LLM_MAX_OUTPUT_TOKENS', { infer: true }),
    };
    if (provider === 'ollama') {
      const baseUrl = this.config.get('OLLAMA_BASE_URL', { infer: true }) ?? 'http://127.0.0.1:11434/v1';
      const apiKey = this.config.get('OLLAMA_API_KEY', { infer: true });
      return apiKey ? { baseUrl, apiKey, defaultModel, ...tuning } : { baseUrl, defaultModel, ...tuning };
    }
    if (provider === 'openai') {
      return { baseUrl: 'https://api.openai.com/v1', apiKey: this.config.get('OPENAI_API_KEY', { infer: true }) ?? '', defaultModel, ...tuning };
    }
    if (provider === 'gemini') {
      return { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', apiKey: this.config.get('GOOGLE_API_KEY', { infer: true }) ?? '', defaultModel, ...tuning };
    }
    return { baseUrl: 'https://api.anthropic.com/v1', apiKey: this.config.get('ANTHROPIC_API_KEY', { infer: true }) ?? '', defaultModel, ...tuning };
  }
  get agentAutoReplyEnabled(): boolean {
    return this.config.get('AGENT_AUTO_REPLY_ENABLED', { infer: true });
  }
  get agentConfidenceThreshold(): number {
    return this.config.get('AGENT_CONFIDENCE_THRESHOLD', { infer: true });
  }
  get agentMaxHistory(): number {
    return this.config.get('AGENT_MAX_HISTORY', { infer: true });
  }
  get agentTypingIndicator(): boolean {
    return this.config.get('AGENT_TYPING_INDICATOR', { infer: true });
  }
  get typingMinMs(): number {
    return this.config.get('WHATSAPP_TYPING_MIN_MS', { infer: true });
  }
  get typingMaxMs(): number {
    return this.config.get('WHATSAPP_TYPING_MAX_MS', { infer: true });
  }
  get typingCharsPerSecond(): number {
    return this.config.get('WHATSAPP_TYPING_CHARS_PER_SECOND', { infer: true });
  }
  get typingJitter(): number {
    return this.config.get('WHATSAPP_TYPING_JITTER', { infer: true });
  }
  get maxPerContactPerHour(): number {
    return this.config.get('WHATSAPP_MAX_PER_CONTACT_PER_HOUR', { infer: true });
  }
  get maxGlobalPerMinute(): number {
    return this.config.get('WHATSAPP_MAX_GLOBAL_PER_MINUTE', { infer: true });
  }
  get quietHoursEnabled(): boolean {
    return this.config.get('WHATSAPP_QUIET_HOURS_ENABLED', { infer: true });
  }
  get quietHoursStartHour(): number {
    return this.config.get('WHATSAPP_QUIET_HOURS_START_HOUR', { infer: true });
  }
  get quietHoursEndHour(): number {
    return this.config.get('WHATSAPP_QUIET_HOURS_END_HOUR', { infer: true });
  }
  get replyWindowSeconds(): number {
    return this.config.get('WHATSAPP_REPLY_WINDOW_SECONDS', { infer: true });
  }
  get batchSize(): number {
    return this.config.get('WHATSAPP_BATCH_SIZE', { infer: true });
  }
  get batchPauseSeconds(): number {
    return this.config.get('WHATSAPP_BATCH_PAUSE_SECONDS', { infer: true });
  }
  get restrictionPauseMinutes(): number {
    return this.config.get('WHATSAPP_RESTRICTION_PAUSE_MINUTES', { infer: true });
  }
  get cappingPauseMinutes(): number {
    return this.config.get('WHATSAPP_CAPPING_PAUSE_MINUTES', { infer: true });
  }
  get restrictionPollSeconds(): number {
    return this.config.get('WHATSAPP_RESTRICTION_POLL_SECONDS', { infer: true });
  }
  get presenceHeartbeatSeconds(): number {
    return this.config.get('WHATSAPP_PRESENCE_HEARTBEAT_SECONDS', { infer: true });
  }

  // --- commerce (Medusa v2, read-only) ---------------------------------------
  get medusaBaseUrl(): string | undefined {
    return this.config.get('MEDUSA_BASE_URL', { infer: true });
  }
  get medusaSecretKey(): string | undefined {
    return this.config.get('MEDUSA_SECRET_KEY', { infer: true });
  }
  get medusaCurrency(): string {
    return this.config.get('MEDUSA_CURRENCY', { infer: true });
  }
  get storefrontUrl(): string | undefined {
    return this.config.get('STOREFRONT_URL', { infer: true });
  }
  /** Manual best-seller list, used only when the store has neither a collection nor sales. */
  get bestSellerHandles(): string[] {
    return (this.config.get('BEST_SELLER_HANDLES', { infer: true }) ?? '')
      .split(',')
      .map((h) => h.trim())
      .filter(Boolean);
  }

  // --- email + OTP -----------------------------------------------------------
  get smtpHost(): string | undefined {
    return this.config.get('SMTP_HOST', { infer: true });
  }
  get smtpPort(): number | undefined {
    return this.config.get('SMTP_PORT', { infer: true });
  }
  get smtpSecure(): boolean {
    return this.config.get('SMTP_SECURE', { infer: true });
  }
  get smtpUser(): string | undefined {
    return this.config.get('SMTP_USER', { infer: true });
  }
  get smtpPass(): string | undefined {
    return this.config.get('SMTP_PASS', { infer: true });
  }
  get mailFrom(): string | undefined {
    return this.config.get('MAIL_FROM', { infer: true });
  }
  get otpValidityMinutes(): number {
    return this.config.get('OTP_VALIDITY_MINUTES', { infer: true });
  }
  get otpMaxAttempts(): number {
    return this.config.get('OTP_MAX_ATTEMPTS', { infer: true });
  }
  get otpResendCooldownSeconds(): number {
    return this.config.get('OTP_RESEND_COOLDOWN_SECONDS', { infer: true });
  }

  // --- voice + image ---------------------------------------------------------
  get whisperUrl(): string {
    return this.config.get('WHISPER_URL', { infer: true });
  }
  get mediaUnderstandingEnabled(): boolean {
    return this.config.get('MEDIA_UNDERSTANDING_ENABLED', { infer: true });
  }
  get agentVoiceReply(): 'mirror' | 'always' | 'never' {
    return this.config.get('AGENT_VOICE_REPLY', { infer: true });
  }
  get ttsVoiceAr(): string {
    return this.config.get('TTS_VOICE_AR', { infer: true });
  }
  get ttsEngine(): 'gemini' | 'elevenlabs' | 'edge' | 'say' {
    return this.config.get('TTS_ENGINE', { infer: true });
  }
  get elevenLabsApiKey(): string | undefined {
    return this.config.get('ELEVENLABS_API_KEY', { infer: true });
  }
  get elevenLabsModel(): string {
    return this.config.get('ELEVENLABS_MODEL', { infer: true });
  }
  get elevenLabsVoiceAr(): string | undefined {
    return this.config.get('ELEVENLABS_VOICE_ID_AR', { infer: true });
  }
  get elevenLabsVoiceEn(): string | undefined {
    return this.config.get('ELEVENLABS_VOICE_ID_EN', { infer: true });
  }
  get geminiApiKey(): string | undefined {
    return this.config.get('GOOGLE_API_KEY', { infer: true });
  }
  get geminiTtsModel(): string {
    return this.config.get('GEMINI_TTS_MODEL', { infer: true });
  }
  get geminiTtsVoiceAr(): string {
    return this.config.get('GEMINI_TTS_VOICE_AR', { infer: true });
  }
  get geminiTtsVoiceEn(): string {
    return this.config.get('GEMINI_TTS_VOICE_EN', { infer: true });
  }
  get edgeTtsPython(): string {
    return this.config.get('EDGE_TTS_PYTHON', { infer: true });
  }
  get ttsVoiceEn(): string {
    return this.config.get('TTS_VOICE_EN', { infer: true });
  }

  // --- website channel (Phase 12) -------------------------------------------
  /** Tenant the public widget lands in: its own slug, else the single-tenant WhatsApp default. */
  get webchatTenantSlug(): string {
    return this.config.get('WEBCHAT_TENANT_SLUG', { infer: true }) ?? this.wahaDefaultTenantSlug;
  }
  get webchatSessionTtlHours(): number {
    return this.config.get('WEBCHAT_SESSION_TTL_HOURS', { infer: true });
  }
  get webchatAutoReplyEnabled(): boolean {
    return this.config.get('WEBCHAT_AUTO_REPLY_ENABLED', { infer: true });
  }
  get webchatMessageRateLimit(): number {
    return this.config.get('WEBCHAT_MESSAGE_RATE_LIMIT', { infer: true });
  }
  get webchatSessionRateLimit(): number {
    return this.config.get('WEBCHAT_SESSION_RATE_LIMIT', { infer: true });
  }
  /**
   * Origins allowed to call the public webchat API. Explicit list wins; empty falls back to
   * the local storefront so a fresh clone works without editing .env.
   */
  get webchatOrigins(): string[] {
    const explicit = this.config
      .get('WEBCHAT_ALLOWED_ORIGINS', { infer: true })
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean);
    if (explicit.length > 0) return explicit;
    const merged = new Set([...this.corsOrigins, 'http://localhost:3100', 'http://127.0.0.1:3100']);
    return [...merged];
  }

  get corsOrigins(): string[] {
    return this.config
      .get('CORS_ORIGINS', { infer: true })
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean);
  }
}
