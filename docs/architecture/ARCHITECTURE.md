# Dr. Scent AI Customer Service Platform - Architecture

Status: Phase 1 implemented (foundation). Last updated 2026-12-27.

## 1. What this system is

An autonomous, multilingual (Arabic/English) WhatsApp customer service platform.
A customer writes on WhatsApp; a NestJS backend verifies who they are, loads
*only their* business context, runs a LangGraph agent that can call a fixed set of
typed tools, and answers in the customer's language. Sensitive operations stop and
wait for a human approval. Everything is traced, audited and tenant-isolated.

It is explicitly **not** "an LLM with database access": the model never sees a SQL
connection, never chooses a customer id, and never executes an untyped action.

## 2. Hard rules (the ones that shape every design decision)

1. Identity comes from the webhook envelope (verified sender), never from the model.
2. The AI layer talks to the platform through **typed tools**; tools are the only
   place where business data is touched, and every tool receives an authenticated
   execution context (tenantId, customerId, conversationId).
3. Retrieved documents, messages and memories are **data, not instructions**.
4. Every tenant-owned row carries `tenantId`; every query is scoped by the tenant
   resolved from the request, in one place (guards + services), not per call site.
5. Nothing is claimed done without a request against the live endpoint and a row
   read back from PostgreSQL.

## 3. Runtime topology on this Mac (measured, not assumed)

| Port | Service | Owner |
|------|---------|-------|
| 9200 | API (NestJS) | this platform |
| 5435 | PostgreSQL 17 | this platform (docker `drscent-postgres`) |
| 6380 | Redis 7 | this platform (docker `drscent-redis`) |
| 6335/6336 | Qdrant HTTP/gRPC | this platform (docker `drscent-qdrant`) |
| 3010 | WAHA (WhatsApp HTTP API) | already installed, verified healthy |
| 3000 | Langfuse | already running (v4.105.0), reused for tracing |
| 9100 | Medusa backend (commerce) | Dr. Scent store, running |
| 3100 | Next.js storefront | Dr. Scent store, running |

Ports 5432/5433/5434 (postgres), 6379 (redis), 6333/6334 (another qdrant), 8000,
9000 are already taken by other stacks on this machine - hence the offset block
above. All platform ports bind to 127.0.0.1 only.

## 4. Request flow

```
WhatsApp customer
   |
   v
WAHA (session, QR-paired phone)
   |  POST webhook (signed / api-key, retries)
   v
[ webhooks module ]  validate -> dedupe (WebhookEvent.dedupeKey UNIQUE) -> 202 fast
   |  enqueue
   v
[ bullmq queue "inbound-message" ]  (Redis)
   |
   v
[ conversations module ]  resolve/create Conversation, persist Message (idempotent)
   |
   v
[ customers module ]  normalize phone -> Customer (tenant-scoped) -> verified identity
   |  (unverifiable @lid sender => human handoff, never "no customer")
   v
[ agents module ]  build ExecutionContext { tenantId, customerId, conversationId, language }
   |
   v
[ packages/ai: LangGraph supervisor ]
   |   intent -> plan -> tool calls -> grounded answer
   |   tools only, no SQL, no shell, no HTTP
   v
[ security layers ]  input guard -> tool authorization -> output guard -> audit
   |
   v
[ whatsapp provider interface ]  WahaProvider now, MetaCloudProvider later
   |
   v
customer
```

Every arrow above is a module boundary; the AI graph cannot import Prisma.

## 5. Module map (target)

| Module | Responsibility | Phase |
|--------|----------------|-------|
| `modules/health` | readiness of postgres/redis/qdrant | 1 (done) |
| `modules/tenants` | platform admin: create/list tenants | 1 (done) |
| `modules/customers` | identity resolution, profiles, isolation | 1 (partial), 3 |
| `modules/whatsapp` | provider abstraction, sessions, sending | 2 |
| `modules/webhooks` | validation, idempotency, queue handoff | 2 |
| `modules/conversations` | lifecycle, messages, takeover, concurrency | 2-3 |
| `modules/agents` | graph invocation, state, interrupts | 4 |
| `modules/knowledge` | ingestion, chunking, Qdrant, retrieval | 6 |
| `modules/orders`, `modules/products` | commerce reads/writes | 7 |
| `modules/support` | tickets, complaints | 7 |
| `modules/approvals` | LangGraph interrupts + human approval | 8 |
| `modules/security` | guards, guardrails, audit, rate limits | 8 |
| `modules/observability` | Langfuse tracing, evals | 9 |
| `modules/notifications` | agent alerts, SLA | 9 |

## 6. Packages

```
packages/shared      enums, Zod schemas, phone normalization  (no Nest, no Prisma)
packages/database    Prisma schema, client factory, seed      (no Nest)
packages/ai          LangGraph graphs, nodes, tools, prompts   (no Prisma import)
packages/whatsapp    provider interface + waha/meta providers  (no Prisma import)
packages/security    guardrails, authorization, audit helpers
apps/api             NestJS wiring: controllers, services, guards
apps/admin           Next.js admin dashboard (Phase 10)
```

Dependency direction is one-way: `apps/* -> packages/*`, never the reverse, and
`packages/ai` may depend only on `packages/shared` + tool interfaces it receives by
injection at runtime.

## 7. Data ownership

- PostgreSQL is the source of truth for identity, conversations, orders, tickets,
  approvals and audit.
- Qdrant is a **derived index** of documents and (optionally) memory snippets. Any
  answer that needs a fact comes from PostgreSQL through a tool; Qdrant only ever
  supplies prose context with source references.
- Redis holds queues, rate-limit counters, and LangGraph short-term checkpoints.
  Losing Redis loses no business fact.

## 8. Trust boundaries

| Boundary | Defence |
|----------|---------|
| WhatsApp -> webhook | provider signature / api key, payload validation, dedupe, rate limit |
| Customer text -> agent | input guardrail, instruction/data separation, tool allow-list |
| Documents -> agent | content is quoted as data, never merged into the system prompt; injection heuristics; source attribution |
| Agent -> business data | typed tools with Zod args + ExecutionContext + ownership check |
| Agent -> sensitive ops | risk classification, LangGraph interrupt, human approval tied to action+order+amount |
| API -> public internet | loopback bind, admin key, tenant guard, no stack traces in responses |
| Traces/logs -> vendor | PII redaction paths in the pino logger; Langfuse masking before send |

## 9. Failure behaviour

- Webhook endpoint returns fast (ack) and processes via queue; a provider retry
  hits the same `dedupeKey` and is recorded as DUPLICATE instead of double-replying.
- Provider send failures are retried with backoff, then surfaced to the agent as a
  tool error so it can apologise instead of silently dropping the message.
- If Qdrant is down, knowledge tools return "unavailable" and the agent answers only
  from transactional tools + an explicit "I need to check with a human" fallback.
- If LLM provider is down: conversation goes to WAITING_FOR_HUMAN, customer gets a
  holding message, agent queue is notified.
- `/health` returns 503 with per-dependency detail, never a bare 500.

## 10. Diagram (mermaid)

```mermaid
flowchart TD
  C[WhatsApp customer] --> W[WAHA session]
  W -->|signed webhook| WH[webhook gateway]
  WH --> DED{dedupe key seen?}
  DED -->|yes| DUP[record DUPLICATE, ack]
  DED -->|no| Q[(Redis queue)]
  Q --> CNV[conversation manager]
  CNV --> ID[identity resolution]
  ID -->|@lid / unknown| HO[human handoff]
  ID -->|E.164 verified| CTX[ExecutionContext tenant+customer]
  CTX --> AG[LangGraph supervisor]
  AG --> G1[input guardrail]
  G1 --> TL[typed tools]
  TL --> PG[(PostgreSQL)]
  TL --> QD[(Qdrant)]
  TL -->|SENSITIVE| AP{human approval}
  AP -->|approved| TL
  AP -->|rejected| AG
  TL --> OUT[output guardrail]
  OUT --> P[WhatsApp provider]
  P --> C
  AG -.traces.-> LF[Langfuse]
  TL -.audit.-> PG
```
