# Phase 1 report - Foundation

Date: 2026-12-27 · Scope: repo inspection, planning artifacts, Phase 1 implementation.
Status: **complete and verified** (acceptance script green, re-run after a restart).

## 1. What was implemented

Monorepo (npm workspaces, TypeScript strict) with a NestJS 12 API, Prisma 7 data layer,
PostgreSQL/Redis/Qdrant infrastructure in Docker Compose, typed configuration, structured
logging with PII redaction, central error handling, tenant isolation and platform-admin
authorization, plus the planning docs the brief asked for before implementation.

## 2. Files created

```
package.json  tsconfig.base.json  .gitignore  .env  .env.example  Makefile  README.md
infra/docker/docker-compose.yml
packages/shared/{package.json,tsconfig.json}
  src/{index.ts,constants.ts,phone.ts,phone.test.ts}
  src/schemas/{tenant.schema.ts,customer.schema.ts}
packages/database/{package.json,tsconfig.json,prisma.config.ts}
  prisma/schema.prisma
  src/{index.ts,seed.ts}
  src/generated/prisma/**            (Prisma 7 generated client, compiled by tsc)
apps/api/{package.json,tsconfig.json,nest-cli.json}
  src/main.ts  src/app.module.ts
  src/config/{env.ts,app-config.service.ts,app-config.module.ts}
  src/common/logger/{app-logger.service.ts,logger.module.ts}
  src/common/filters/all-exceptions.filter.ts
  src/common/pipes/zod-validation.pipe.ts
  src/common/prisma/{prisma.service.ts,prisma.module.ts}
  src/common/redis/{redis.service.ts,redis.module.ts}
  src/common/security/admin-key.guard.ts
  src/common/tenancy/{tenant.guard.ts,tenant.decorator.ts}
  src/common/http/request.types.ts
  src/modules/health/{health.controller.ts,health.service.ts,health.module.ts}
  src/modules/tenants/{tenants.controller.ts,tenants.service.ts,tenants.module.ts}
  src/modules/customers/{customers.controller.ts,customers.service.ts,customers.module.ts}
docs/architecture/{ARCHITECTURE.md,ERD.md,DECISIONS.md,PHASES.md,GAP-ANALYSIS.md}
docs/architecture/architecture-poster.png      (3200x2000, dark poster)
docs/architecture/architecture-poster.html     (poster source)
scripts/verify_phase1.sh
```

## 3. Database migrations

`packages/database/prisma/migrations/20261227123908_init/migration.sql` - 13 models,
7 enums, unique constraints that carry security weight
(`Customer(tenantId, normalizedPhone)`, `Message(tenantId, externalId)`,
`WebhookEvent(dedupeKey)`), FK cascades, and indexes on every tenant-scoped read path.

## 4. Tests executed

| Test | Command | Result |
|------|---------|--------|
| Unit (phone normalization / identity rules) | `npm test` | 5/5 pass |
| TypeScript strict build (shared, database, api) | `npm run build` | clean |
| Prisma migration | `prisma migrate dev --name init` | applied, 11 tables in `public` |
| Dev seed | `npm run db:seed` | 1 tenant, 1 user, 1 customer, 1 conversation, 2 messages |
| Acceptance | `make verify` (`scripts/verify_phase1.sh`) | 22/22 checks pass |
| Hardening | `make verify-hardening` (`scripts/verify_phase1_hardening.py`) | 26/26 checks pass |
| Boot validation | bad ADMIN_API_KEY / dead DATABASE_URL | exit 1, actionable message, <1 s |
| Restart persistence | API process killed + restarted | same rows, `/health` 200 |

Acceptance detail (all real requests + real rows, probe row deleted afterwards):
container health, 11 tables, 1 applied migration, `/health` 200 with
database/redis/qdrant `up` (7/4/9 ms), `/health/live` 200, tenants 401/401/200,
customers 401 without tenant / 401 unknown tenant / 200 for the seeded tenant,
create customer 201 -> row read back from PostgreSQL -> `AuditLog` row present -> deleted,
422 for unverifiable phone, 422 for `@lid` identity, 400 for schema-invalid payload,
400 for invalid tenant slug.

## 4b. Verification round 2 - hardening (added after the first report)

`make verify` (happy path + contract) and `make verify-hardening`
(`scripts/verify_phase1_hardening.py`) both pass: 22/22 and 26/26.

Hardening matrix (each item is a real request against the live API and a real row):

| Area | Check | Result |
|------|-------|--------|
| Multi-tenancy | tenant A listing contains 0 of tenant B's customer ids | pass |
| Multi-tenancy | tenant B sees exactly its own 3 rows | pass |
| Multi-tenancy | customer id + wrong tenant in SQL returns 0 rows | pass |
| Pagination | limit=2 -> 2 items + nextCursor; page 2 -> 1 item; no overlap | pass |
| Search | Arabic name "أحمد" matches; phone digits match; junk matches nothing | pass |
| Concurrency | 8 parallel POSTs of the same phone: exactly one 201, seven 409, one row | pass |
| Input | malformed JSON -> 400; unknown route -> 404 with structured body | pass |
| Input | invalid tenant uuid -> 400 (was a 500 before the fix) | pass |
| Auth | empty admin key -> 401 | pass |
| CORS | no Access-Control-Allow-Origin when CORS_ORIGINS is empty | pass |
| Binding | listener is 127.0.0.1:9200 only (no 0.0.0.0, no wildcard) | pass |
| DB | unique (tenantId, normalizedPhone) rejected at SQL level too | pass |
| DB | 19 indexes on the hot tables | pass |
| DB | deleting a tenant cascades customers + audit rows to 0 | pass |
| Hygiene | all throwaway tenants removed; seed data untouched (1 tenant, 1 customer, 2 messages) | pass |
| Config | ADMIN_API_KEY too short -> boot aborts, exit 1, exact message | pass |
| Resilience | QDRANT_URL pointing at a dead port -> /health 503 with qdrant down, /health/live still 200, other endpoints unaffected | pass |
| Resilience | unreachable DATABASE_URL -> boot aborts in <1s with actionable message | pass |
| Logs | 18 request log lines from the hardening run contain no phone, name, email, header or key; stack traces redacted | pass |

### Defects found and fixed in this round

1. **Unreachable database made the API hang instead of failing fast.** Prisma 7's
   `$connect()` is lazy with driver adapters (measured: resolves in 55 ms against a
   dead port without opening a socket), so the boot check proved nothing. Now the pool
   gets `connectionTimeoutMillis: 5000` and `PrismaService` performs a real
   `SELECT 1` under an 8 s timeout; a bad URL aborts boot with
   `PostgreSQL is unreachable (host:port/db): ...` and exit code 1.
2. **A malformed `x-tenant-id` produced a 500.** The raw value reached Prisma and
   raised `invalid input syntax for type uuid`. Now `TenantGuard` validates the uuid
   (and the slug format) and answers 400 `INVALID_TENANT_ID` / `INVALID_TENANT_SLUG`.
3. **404/405 were reported with code `INTERNAL_ERROR`.** The exception filter now maps
   HTTP status to a stable code (`NOT_FOUND`, `BAD_REQUEST`, `CONFLICT`, ...) and only
   lets domain-specific codes override it.
4. **`make health` piped curl into python** (fragile, and it trips command-approval
   guards). It now prints the liveness code, the readiness code and the raw JSON.

### Still not covered (and why)

- WhatsApp inbound/outbound: no paired session yet, so this cannot be exercised
  (Phase 2 delivers the code and tests it against a captured signed payload).
- Postgres/Redis container restart: not performed, because a `docker compose restart`
  is a lifecycle action needing your approval; the API-restart persistence test passed
  and the data lives on named volumes.
- RLS, rate limiting, human-agent auth: Phase 8 / Phase 10 by design.

## 5. Known limitations (honest list)

- Phase 1 only: no WhatsApp webhook, no agent, no RAG, no admin UI yet. Those are
  Phases 2-11 in `docs/architecture/PHASES.md`.
- The seeded customer/conversation is **dev seed data** written by `src/seed.ts`,
  clearly tagged `dev-seed`; no business feature depends on it.
- No LLM credentials present yet, so the agent cannot be exercised; `LLM_PROVIDER=ollama`
  is preset as a placeholder until a key or a local model is chosen.
- Langfuse runs on this Mac but this project has no Langfuse key pair yet (Phase 9).
- WhatsApp pairing (QR scan) has not happened, so inbound traffic cannot be proven yet;
  Phase 2 will test the webhook path with a signed replay plus real sends once paired.
- RLS is planned (Phase 8). Today isolation is code-enforced and tested.
- The repo is not a git repository yet (`git init` not run) - the tree is ready for it.
- Disk on this Mac is at 98% (3.8 GB free). Docker build cache holds ~991 MB that
  `docker builder prune` would reclaim if space is needed.

## 6. Remaining tasks

Phase 2 (WhatsApp provider + webhook + idempotency), then 3-11 per the plan. Phase 2
needs a paired WAHA session to prove live inbound traffic; everything else in it is
buildable and testable now.
