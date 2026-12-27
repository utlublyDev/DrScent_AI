# Phased implementation plan

Each phase ends with: code merged, migrations applied, `make verify` green, docs
updated, and a report of what is proven vs still open. No phase is "done" because it
compiles.

| # | Phase | Deliverable | Acceptance (must be a real request / real row) | Status |
|---|-------|-------------|--------------------------------------------------|--------|
| 1 | Foundation | monorepo, NestJS, Prisma+Postgres, Redis, Qdrant, health, config, seed | `/health` 200 with all three deps up; tables + `_prisma_migrations` rows; tenant CRUD with admin key; cross-tenant read refused | **DONE** |
| 2 | WhatsApp | `WhatsAppProviderInterface`, `WahaProvider`, webhook gateway, idempotency, outbound send, message persistence | signed webhook POST -> Message row; duplicate POST -> DUPLICATE, one row; outbound send through WAHA API observed in logs | **DONE** (live, paired session) |
| 3 | Customers | identity resolution, 360 profile endpoint, ownership validation, verification + merge, explicit session binding | profile returns live identity/stats/history and marks unconnected integrations explicitly; cross-tenant reads are 404; `@lid` sender -> handoff not guess; verify writes an audit row; merge moves conversation history | **DONE** |
| 4 | Agent | LangGraph supervisor (`screen -> classify -> answer|escalate`), intent classification, deterministic guardrail, decision journal | answers in `ar`/`en` from real LLM calls; factual questions escalate instead of inventing; injection caught before the model; dry-run never sends | **DONE** (Langfuse tracing = Phase 9) |
| 5 | Intelligence | short-term checkpoints, long-term memory with provenance, preferences | memory written from a conversation, read back in next conversation, expires correctly | pending |
| 6 | RAG | ingestion pipeline, chunking, embeddings, Qdrant retrieval, citations | upload a real PDF, ask about it, answer cites the source; unanswerable question -> explicit fallback | pending |
| 7 | Business tools | product search, order status, tickets, cancellation/refund requests | tool calls hit real data; refund without approval is impossible | pending |
| 8 | Security | guardrails, tool risk policy, approvals with LangGraph interrupts, RLS, rate limits | injection suite passes; cross-tenant suite passes; refund blocked until approved | pending |
| 9 | Observability | Langfuse traces, eval datasets, cost/token dashboards | trace per conversation with masked PII; eval run produces scores | pending |
| 10 | Admin | Next.js dashboard: conversations, customers, knowledge, config, security, analytics | live conversation visible, takeover works, return-to-AI works | pending |
| 11 | Production | load test, backup/restore drill, failure recovery, deployment docs | restore drill reproduces data; chaos test (kill redis/LLM) degrades as specified | pending |
| 12 | Web channel | `Channel` on Conversation/Message, `WebSession` bearer sessions, `/api/v1/webchat/*` (session, messages, SSE stream), `OutboundDispatcher`, cards/chips in `AgentResult`, email + WhatsApp-OTP identity linking, `POST /conversations/:id/reply` | real web session -> Message row channel=WEB -> agent reply on the stream -> `agent.decision` audit row; escalation -> human reply over the API -> AI silent -> resume; anonymous order question leaks nothing and email OTP unlocks the real order; phone OTP merges web history into the WhatsApp customer and the agent recalls it; bad token / wrong origin / other tenant / rate limit refused; WhatsApp flow unchanged | **DONE** (`docs/PHASE12-REPORT.md`) |
| 13 | Storefront widget | chat widget in `~/dr-scent-web` (pill + panel, cards, chips, EN/AR RTL, OTP + WhatsApp-link panels, SSE reconnect, handoff banner) against the existing `/api/v1/webchat/*` API — agent untouched | live EN/AR answers with cards, add-to-cart from a card, reload restore, page context, email-OTP UI, human handoff + resume, reconnect with no duplicate | **DONE** (`~/dr-scent-web/docs/PHASE13-WIDGET-REPORT.md`) |
| 14 | Backend fixes (authorised freeze exception) | deterministic `planTurn()` before the model, answer-first routing with a `clarify` fallback, policy facts from Medusa shipping/regions, curated best sellers + real offers with a journalled source | `npm test` 23/23; `verify_phase12` **35/35**; 20-question set 18/20 answered, 2 escalations (both explicit human requests); living-room diffuser question recommends real products with cards | **DONE** (`docs/PHASE14-REPORT.md`) |

Phase 12 was built before 5-11 at the product's request: the storefront needed the website
as a second channel, and both channels share the same agent, status machine and audit trail.
Phases 5-11 remain as specified and slot underneath it unchanged.

## Phase 1 checklist (detail)

- [x] npm workspaces monorepo, strict TS, single tsconfig base
- [x] `packages/shared`: enums, Zod schemas, phone normalization + unit tests
- [x] `packages/database`: Prisma schema (13 models), client factory, idempotent seed
- [x] `apps/api`: NestJS 12, typed config with Zod boot validation, pino logger with
      PII redaction, central exception filter, Prisma/Redis modules, health endpoint
- [x] tenancy: `TenantGuard` + `@Tenant()` decorator; admin: `AdminKeyGuard` (constant-time)
- [x] `infra/docker`: postgres 17 :5435, redis 7 :6380, qdrant :6335
- [x] `scripts/verify_phase1.sh`: end-to-end acceptance with cleanup
- [ ] RLS (Phase 8), auth for human agents (Phase 10), admin UI (Phase 10)

## Phase 2 entry criteria

- WAHA session paired (needs the customer's phone to scan the QR) - everything else in
  Phase 2 can be built and tested with the real WAHA webhook plumbing plus a signed
  replay of a captured payload.
