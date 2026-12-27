# Phase 12 — Web Channel for Dr. Scent AI (task brief for Hermes)

Repo: ~/DrScent_AI (NestJS API :9200, Prisma/Postgres, Redis/BullMQ, Qdrant,
LangGraph supervisor in packages/ai, WhatsApp via WAHA, Medusa commerce
read-only tools, email-OTP verification, voice media).
Storefront: Next.js :3100. Medusa backend: :9100.

## Goal
Add the website as a second channel into the EXISTING agent and customer
service. One brain, two channels. Do not build a separate web bot, do not
change WhatsApp behavior, do not touch .env or secrets.

## Read first
- README.md, docs/architecture/ARCHITECTURE.md, PHASES.md, ERD.md
- packages/database/prisma/schema.prisma
- apps/api/src/modules/agents/agent.service.ts
- apps/api/src/modules/inbound/, conversations/, whatsapp/, commerce/,
  verification/
- packages/ai/src/agent/agent-state.ts and tools.ts

## Known blockers (verified)
1. No channel in schema: Conversation has only WhatsApp sessionId, Message
   has no channel, IdentityKind has no WEB.
2. AgentService.replyTo sends via WhatsappService directly.
3. Inbound assumes verified phone identity; web visitors are anonymous.
4. AgentResult is text-only; ProductFact lacks image/variantId.
5. No public API: admin-key + loopback only. Browser must never see admin key.

## Implement
1. Schema migration: enum Channel { WHATSAPP WEB } on Conversation and
   Message (default WHATSAPP); IdentityKind.WEB with
   identityKey="web:<uuid>", status PENDING until verified; WebSession model
   (tenantId, customerId?, conversationId?, tokenHash, locale, market,
   cartId, pageContext Json, lastSeenAt, expiresAt).
2. apps/api/src/modules/webchat/: POST /api/v1/webchat/session (create/resume,
   returns token + history + greeting/chips), POST /api/v1/webchat/messages
   (persist Message channel=WEB, externalId=client UUID for idempotency,
   enqueue on existing BullMQ inbound queue with channel discriminator,
   202), GET /api/v1/webchat/stream (SSE; polling fallback acceptable).
   Origin allow-list, rate limiting, hashed session tokens
   (Authorization: Bearer), Zod validation, tenant scoping as everywhere.
3. OutboundDispatcher interface: send(conversation, payload) routes to
   WhatsappService or web SSE by channel/last customer channel.
   AgentService must call the dispatcher, never WhatsApp directly.
   Voice remains WhatsApp-only.
4. Extend AgentResult with optional cards (ProductFact + imageUrl,
   variantId, handle) and chips; AgentRequest gains channel + pageContext
   {path, productHandle?, cartId?, market, currency}, backend-derived only.
5. Identity linking: reuse EmailChallenge/VerificationService for email OTP;
   phone OTP via WhatsApp to link a web session to an existing PHONE
   customer, then reuse Phase 3 merge. Never merge unverified identities.
   Anonymous web users must not read orders.
6. Human handoff: existing status machine unchanged (WAITING_FOR_HUMAN,
   HUMAN_ACTIVE blocks AI on both channels, resume returns to AI).
   Add POST /conversations/:id/reply (admin key) routed via dispatcher so
   CS can answer web chats before the Phase 10 dashboard exists.
7. Storefront widget is a separate step; backend must expose everything it
   needs (greeting, chips, cards, cart context) via the webchat API.

## Rules
- Follow existing conventions: thin controllers, services own logic,
  tenant-scoped queries, PII-redacted logs, no stack traces in responses,
  typed tools only, model never chooses customer/tenant ids.
- Every privileged write lands in AuditLog; agent decisions journaled as now.
- Update README endpoints table, docs/architecture/PHASES.md (add Phase 12),
  and write docs/PHASE12-REPORT.md (proven vs open, like previous phases).

## Acceptance (real request, real row — no phase is done because it compiles)
- scripts/verify_phase12.sh: web session → message → Message row
  channel=WEB → agent reply received via stream → AuditLog decision row.
- OTP link merges web history into WhatsApp customer; agent recalls context
  across channels.
- Escalate from web → WAITING_FOR_HUMAN; human reply via API reaches web
  stream; AI silent while HUMAN_ACTIVE; resume works.
- Anonymous order question reveals nothing; after email OTP, order_status
  works as on WhatsApp.
- Cross-tenant + bad-token + wrong-origin requests refused; rate limit hits.
- Regression: make typecheck, make test, make verify, verify-phase2/3 green;
  WhatsApp flow unchanged.
