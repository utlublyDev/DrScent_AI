# Architecture decisions

## ADR-001 - Platform ports are offset, not default
Decision: API 9200, Postgres 5435, Redis 6380, Qdrant 6335/6336.
Why: measured on this machine, 5432/5433/5434, 6379, 6333/6334, 3000, 3010, 8000,
9000, 9100 are all occupied by other stacks. Default ports would either fail to bind
or silently attach to somebody else's database.

## ADR-002 - The platform owns its own PostgreSQL; commerce data is mirrored
Decision: platform schema in `drscent_ai` (port 5435). Medusa (port 9100) remains the
source of truth for the live shop catalogue and orders; Phase 7 adds `Product`/`Order`
mirror tables with `externalId` + `syncedAt`, filled by a sync job and refreshed on
demand at read time.
Why: the AI needs low-latency, tenant-scoped queries and an audit trail it controls,
and must not couple agent logic to the Medusa API shape. Mirroring also keeps the
storefront running if the AI platform is down - and vice versa.

## ADR-003 - WhatsApp is an interface, WAHA is just the first implementation
Decision: `WhatsAppProviderInterface` (sendMessage, sendMedia, getConnectionStatus,
getSessionInformation, handleIncomingWebhook, markMessageAsRead) with `WahaProvider`
now and `MetaCloudProvider` later. LangGraph never imports a provider.
Why: WAHA is a testing-grade, unofficial client; production may move to Meta Cloud API.
The agent's business logic must survive that switch unchanged.

## ADR-004 - TypeScript 5.9.3, not 7.x
Decision: pin `typescript@5.9.3`.
Why: TypeScript 7 is the native-port compiler; NestJS 12's decorator metadata
(`emitDecoratorMetadata`) path is built and tested against the 5.x line. Verified by
actually compiling the app; revisit when Nest publishes TS7 guidance.

## ADR-005 - Prisma CLI and client pinned to the same version (7.10.1)
Decision: `prisma@7.10.1` + `@prisma/client@7.10.1`.
Why: at the time of install, npm `latest` for `prisma` was 8.0.1 while
`@prisma/client` was still 7.10.1. Mixing CLI and client across a major version is a
classic source of generated-client drift, so both are pinned to the matched pair.

## ADR-006 - Tenant isolation in code first, RLS second
Decision: Phase 1 enforces isolation with `TenantGuard` + service-level `where { tenantId }`.
Phase 8 adds Postgres RLS with a per-transaction `app.tenant_id`.
Why: RLS alone is not enough (background jobs, migrations), and code alone is not
auditable proof. Two independent layers, added in the order that keeps the app working.

## ADR-007 - Health checks are hand-written, no @nestjs/terminus
Decision: `/health` probes Postgres (`SELECT 1`), Redis (`PING`) and Qdrant (`/healthz`)
directly and returns per-dependency latency, 200/503.
Why: one fewer dependency and full control over the payload the admin UI will render.
Custom health indicators in terminus change shape between majors; this does not.

## ADR-008 - Identity is resolved on the backend, never by the model
Decision: the webhook envelope (session + chat id) is normalized to E.164 and resolved
to a `Customer` inside the tenant before the agent runs. The agent receives
`ExecutionContext { tenantId, customerId, conversationId }` and no tool accepts a
customer id argument.
Why: prompt injection's most expensive failure mode is "read another customer's
orders". Removing the parameter removes the attack.

## ADR-009 - Redis stores no business fact
Decision: Redis = queues, rate limits, LangGraph checkpoints. If the Redis volume is
lost, no customer, conversation, message or order is lost; only in-flight work.
Why: keeps backup/restore semantics simple and the Postgres schema authoritative.

## ADR-010 - Arabic/English is data, not a prompt trick
Decision: `Customer.preferredLanguage`, `Conversation.language`, `Tenant.defaultLanguage`
are columns; the graph receives the language in its context and the eval suite scores
Arabic answers separately.
Why: language must survive restarts, handoffs and human agents, and must be testable.
