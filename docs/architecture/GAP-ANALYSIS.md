# Repository inspection, reusable assets and missing credentials

## What already exists on this machine and can be reused

| Asset | State (verified) | How this platform uses it |
|-------|------------------|---------------------------|
| WAHA at `http://127.0.0.1:3010` | container `waha` healthy, image `devlikeapro/waha:arm-2026.11.1`, WAHA Core tier (1 session), API key stored hashed in `~/waha-stack/waha/.env`, plaintext in `~/waha-stack/CREDENTIALS.md` | Phase 2 provider. Key already copied into this project's `.env`. |
| Langfuse v4.105.0 at `http://127.0.0.1:3000` | running (web+worker+clickhouse+pg+redis+minio) | Phase 9 tracing. Needs a Langfuse **project** API key pair. |
| Medusa 2.x backend at `http://127.0.0.1:9100` | node process running, repo `~/dr-scent-medusa` (Turborepo, `apps/backend`), PostgreSQL-backed | Phase 7 commerce source of truth (products/orders) to mirror into `Product`/`Order`. |
| Next.js storefront at `http://127.0.0.1:3100` | running | Not used by the API; admin UI is a separate app (`apps/admin`). |
| Qdrant at `:6333` | running for another project (collections `nutqx_company_policy`, `rag_document`) | **Not reused.** This platform runs its own Qdrant on 6335 so the other project's data stays untouched. |
| Node 22.22.2 (nvm), npm 10.9.7 | ok | runtime for everything. |
| Docker Desktop 29.5.2, 8 CPUs, 7.75 GiB VM RAM | ok | infra containers use ~700 MB total. |

## Deliberately NOT reused

- The other Qdrant instance (data isolation).
- The langfuse Postgres/Redis (those belong to Langfuse; the platform has its own).
- `~/dr-scent-medusa` database directly: no cross-database reads; integration is by API
  (ADR-002).

## Missing credentials / external integrations

| Item | Needed for | Status | Workaround until provided |
|------|-----------|--------|---------------------------|
| LLM API key (OpenAI / Gemini / Anthropic) or local Ollama | Phase 4 real agent answers | **missing** | `LLM_PROVIDER=ollama` is preset in `.env`; if no Ollama is installed, Phase 4 gets a clearly-marked deterministic stub provider that is NOT presented as an LLM |
| Langfuse public + secret key for this project | Phase 9 traces | missing (Langfuse itself runs) | create a project in the Langfuse UI, put keys in `.env`; tracing disabled until then |
| WhatsApp session pairing (QR scan) | Phase 2 live inbound | blocked on the customer's phone | build + test webhook path by replaying a captured payload through the same validation/dedupe code |
| Meta WhatsApp Cloud API credentials | future provider | not needed yet | `MetaCloudProvider` stays an unimplemented adapter with failing-until-configured guard |
| Real product/order data access | Phase 7 | available via Medusa API; publishable key needed for store endpoints | generate a Medusa publishable API key and add it as `MEDUSA_PUBLISHABLE_KEY` |
| Admin UI auth (OIDC or password + JWT) | Phase 10 | undecided | Phase 10 default: argon2 password + short-lived JWT, refresh in httpOnly cookie |

## Environment variables

Every variable the platform reads is documented in `.env.example` and validated at
boot by `apps/api/src/config/env.ts`. Adding a variable means: schema entry,
`AppConfig` getter, `.env.example` line - all three, or the app will not boot with it.
