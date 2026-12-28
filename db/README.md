# Database snapshot — Dr. Scent AI agent

Full snapshot of the local Postgres database (`drscent_ai`, PostgreSQL 17, Prisma schema) and the
Qdrant knowledge collection, taken 2026-12-28.

## Contents

| File | What | Size |
| --- | --- | --- |
| `postgres/drscent_ai.sql.gz` | `pg_dump --no-owner --no-privileges` of the `drscent_ai` database (dev tenant, 14 tables) | ~395 KB |
| `qdrant/drscent_knowledge.snapshot` | Qdrant snapshot of collection `drscent_knowledge_a4618197_4e7a_4ce0_b8b3_d7aeff42a0fb` (639 points, 768-dim, cosine) | 6.7 MB |

Row counts in the dump: `Message` 1143, `WebhookEvent` 1035, `AuditLog` 1003, `Customer` 335,
`Conversation` 331, `WebSession` 320, `EmailChallenge` 10, `_prisma_migrations` 4,
`WhatsAppSession` 1, `PhoneChallenge` 1. Empty: `Tenant` rows exist (1), `CustomerMemory`,
`CustomerPreference`, `User` 0.

SHA-256 of the snapshot file matches the Qdrant-reported checksum:
`b5892f56faba71db3ce95a4a3208e6d009c5e2a1ba234014fb813d2f82eb25af`.

## Restore

Postgres (inside the `drscent-postgres` container, or any Postgres 17 with the `drscent` role):

```bash
createdb -U drscent drscent_ai
gunzip -c postgres/drscent_ai.sql.gz | psql -U drscent -d drscent_ai
npx prisma migrate deploy   # marks nothing new if _prisma_migrations is already in the dump
```

Qdrant (container `drscent-qdrant`, port 6335):

```bash
curl -X POST "http://127.0.0.1:6335/collections/drscent_knowledge_a4618197_4e7a_4ce0_b8b3_d7aeff42a0fb/snapshots/upload" \
  -F "snapshot=@qdrant/drscent_knowledge.snapshot"
```

Or rebuild the collection from source instead of restoring the snapshot:
`python3 scripts/ingest_knowledge.py` (needs `data/knowledge/raw/` and `data/catalog/`, both committed).

## Scrubbed before publishing

Credentials and session secrets were replaced with `REDACTED` / `REDACTED_<id>` in an export copy
(never in the live database):

- `WhatsAppSession.webhookSecret`, `WhatsAppSession.externalId`
- `User.passwordHash`, `User.email`
- `WebSession.tokenHash`
- `EmailChallenge.codeHash`, `EmailChallenge.email`
- `PhoneChallenge.codeHash`, `PhoneChallenge.phoneDigits`
- `AuditLog.ipAddress`

Nothing else was altered. Connection strings, API keys (WAHA, OpenAI, Medusa, Langfuse), SMTP
credentials and the `ADMIN_API_KEY` live only in `.env` and are not part of the dump.
