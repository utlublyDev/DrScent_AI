# Dr. Scent AI Customer Service Platform

Autonomous, multilingual (Arabic/English) WhatsApp customer-service platform.
NestJS + Prisma + PostgreSQL + Redis + Qdrant + LangGraph + Langfuse, with a
WhatsApp provider abstraction (WAHA now, Meta Cloud API later).

**Current status: Phases 1-4 and 12 implemented and verified** (foundation, WhatsApp
integration against a real paired session, Customer 360 with identity verification/merge,
the LangGraph customer-service supervisor, and - Phase 12 - the website as a second channel
into the same agent). Phases 5-11 are specified in `docs/architecture/PHASES.md` and are not
built yet.

One brain, two channels: a website visitor talks to the same supervisor, the same status
machine (`WAITING_FOR_HUMAN` / `HUMAN_ACTIVE`) and the same audit trail as a WhatsApp
customer. See `docs/PHASE12-REPORT.md`.

## Quick start

```bash
cd ~/DrScent_AI
make up          # postgres:5435, redis:6380, qdrant:6335
make migrate     # prisma migrate dev --name init
make seed        # dev tenant + admin user + demo customer/conversation
make build
make start       # API on http://127.0.0.1:9200
make verify           # phase-1 acceptance (contract + write path)
make verify-hardening # isolation, concurrency, redaction, DB constraints
make verify-phase2    # webhook HMAC, idempotency, queue/worker, identity, handoff
make verify-phase3    # customer 360, ownership, verification, merge, session binding
make verify-phase12   # website channel: session, stream, handoff, OTP link, cross-channel
```

`make dev` runs the API with watch instead of `start`.

On this machine the API is supervised by the launchd agent `com.drscent.api` (KeepAlive,
working directory `apps/api`, stdout/stderr → `~/Library/Logs/drscent-api.log`). Do **not**
start a second `node apps/api/dist/main.js` by hand — it loses the bind to the agent with
`EADDRINUSE`. `make start` and `make restart` detect the agent and use `launchctl kickstart -k`
instead; `make stop` boots the agent out. Check it with `launchctl list | grep com.drscent.api`.

## Endpoints (Phase 1)

| Method | Path | Auth |
|--------|------|------|
| GET | /health | none (returns 503 when a dependency is down) |
| GET | /health/live | none |
| GET | /api/v1/tenants | `x-admin-key` |
| POST | /api/v1/tenants | `x-admin-key` |
| GET | /api/v1/customers | `x-tenant-id` (or `x-tenant-slug`) |
| POST | /api/v1/customers | `x-tenant-id` |
| POST | /api/v1/webhooks/waha | HMAC-SHA512 signature (`X-Webhook-Hmac`) - no tenant header |
| GET | /api/v1/whatsapp/sessions | `x-admin-key` + `x-tenant-id` |
| POST | /api/v1/whatsapp/messages | `x-admin-key` + `x-tenant-id` |
| POST | /api/v1/whatsapp/webhooks/wire | `x-admin-key` + `x-tenant-id` |
| POST | /api/v1/whatsapp/sessions/bind | `x-admin-key` + `x-tenant-id` |
| GET | /api/v1/customers/:id | `x-tenant-id` (customer 360) |
| GET | /api/v1/customers/:id/conversations | `x-tenant-id` |
| POST | /api/v1/customers/:id/verify | `x-admin-key` + `x-tenant-id` |
| POST | /api/v1/customers/:id/merge | `x-admin-key` + `x-tenant-id` |
| GET | /api/v1/conversations/:id/messages | `x-tenant-id` |
| POST | /api/v1/conversations/:id/agent | `x-tenant-id` (dry run) · `?send=true` also needs `x-admin-key` |
| POST | /api/v1/conversations/:id/resume | `x-tenant-id` + `x-admin-key` (hand a thread back to the AI) |
| POST | /api/v1/conversations/:id/reply | `x-tenant-id` + `x-admin-key` (a human answers; routed to the conversation's channel) |

### Website channel (Phase 12) - public, browser-facing

No admin key ever reaches a browser: the session bearer token is the only credential, and
tenant / customer / conversation are resolved from it server-side.

| Method | Path | Auth |
|--------|------|------|
| POST | /api/v1/webchat/session | none (Origin allow-list); body `{token?}` resumes |
| GET | /api/v1/webchat/session | `Authorization: Bearer <token>` - history + identity state |
| POST | /api/v1/webchat/messages | `Authorization: Bearer <token>`; `clientMessageId` is the idempotency key; returns 202 |
| GET | /api/v1/webchat/stream | `?token=` (EventSource cannot send headers) - SSE `ready`/`message`/`status`/`typing` |
| POST | /api/v1/webchat/verify/email | `Authorization: Bearer <token>` - starts the order-access OTP |
| POST | /api/v1/webchat/verify/email/confirm | `Authorization: Bearer <token>` |
| POST | /api/v1/webchat/link/phone | `Authorization: Bearer <token>` - code over WhatsApp |
| POST | /api/v1/webchat/link/phone/confirm | `Authorization: Bearer <token>` - proves the number and merges the web identity |

`x-admin-key` and the database password are in `.env` (mode 600, git-ignored).

## Layout

```
apps/api                 NestJS application (controllers thin, services own logic)
packages/shared          enums, Zod schemas, phone normalization (+ unit tests)
packages/database        Prisma schema, client factory, seed
infra/docker             docker compose for postgres/redis/qdrant
scripts/verify_phase1.sh end-to-end acceptance
docs/architecture        architecture, ERD, ADRs, phases, gap analysis
```

## Tests

```bash
make test        # node:test unit tests (phone normalization, identity rules)
make typecheck   # tsc --noEmit across all workspaces
make verify      # live acceptance against running containers + API
```

## LLM

Provider-agnostic: `packages/ai` talks to any OpenAI-compatible `/chat/completions`
endpoint behind one `LlmClient` interface (retries only network/429/5xx, typed errors,
never logs the key).

Current configuration (see `.env`, mode 600, git-ignored):

```
LLM_PROVIDER=ollama
LLM_MODEL=deepseek-v4.1-flash:cloud
OLLAMA_BASE_URL=https://ollama.com/v1
OLLAMA_API_KEY=...
```

Prove the key and endpoint in one command - a real completion, not a mock:

```bash
make llm-smoke
```

## Security posture (already enforced in Phase 1)

- API binds to 127.0.0.1 only; all infra ports bind to loopback.
- Environment validated at boot (Zod); the process refuses to start on bad config.
- Admin endpoints need a constant-time-compared key; tenant endpoints need a verified tenant.
- Customer lookups are always tenant-scoped; phone numbers normalized to E.164,
  WhatsApp privacy ids (`@lid`) rejected as unverifiable.
- Every privileged write (`tenant.created`, `customer.created`) lands in `AuditLog`.
- Logs redact authorization headers, api keys, phone numbers, emails; error responses
  never include stack traces.

## Knowledge layer (Phase 16)

RAG over dr-scent.com + the catalog PDF into a per-tenant Qdrant collection; the agent calls
`knowledge_search` (hybrid dense + BM25, top-5, score floor) and cites chunk ids in the decision
journal. See `docs/PHASE16-REPORT.md`.

```bash
make ingest        # crawl (resumable, robots 10s) + PDF OCR (cached) + chunk + embed + report
make ingest-crawl  # website step only
make verify-phase16 # 20-question EN+AR proof against the live API
```

Ingestion is manual today and idempotent (re-run with no site change: 3 sitemap requests,
embedded=0). Proposed schedule once approved: nightly 03:00 Asia/Dubai
(`cd ~/DrScent_AI && make ingest >> /tmp/ingest-nightly.log 2>&1`), alerting only when the run
fails or `failed` grows. The catalog PDF lives at `data/catalog/drscent-catalog.pdf` (gitignored;
the agent answers machine specs from the PDF, price/stock from Medusa).

## Documentation

- `docs/architecture/ARCHITECTURE.md` - flow, modules, trust boundaries
- `docs/architecture/ERD.md` - schema as implemented + target schema per phase
- `docs/architecture/DECISIONS.md` - ADR-001..010
- `docs/architecture/PHASES.md` - the 11-phase plan with acceptance criteria
- `docs/architecture/GAP-ANALYSIS.md` - reusable assets, missing credentials
