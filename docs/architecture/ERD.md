# Database design (PostgreSQL + Prisma)

Phase 1 tables are implemented in `packages/database/prisma/schema.prisma`.
Tables marked (P2..P9) are specified here and land with their phase, in the same
migration style - no table is created empty "just in case".

## Core (implemented, Phase 1)

```mermaid
erDiagram
  Tenant ||--o{ User : has
  Tenant ||--o{ Customer : has
  Tenant ||--o{ WhatsAppSession : has
  Tenant ||--o{ WebhookEvent : has
  Tenant ||--o{ AuditLog : has
  Customer ||--o{ CustomerPreference : has
  Customer ||--o{ CustomerMemory : has
  Customer ||--o{ Conversation : opens
  WhatsAppSession ||--o{ Conversation : serves
  User ||--o{ Conversation : "assigned to"
  Conversation ||--o{ Message : contains
  User ||--o{ Message : sent

  Tenant {
    uuid id PK
    string slug UK
    string name
    enum status
    string defaultLanguage
    string timezone
    datetime deletedAt
  }
  User {
    uuid id PK
    uuid tenantId FK
    string email
    enum role
    bool isActive
  }
  Customer {
    uuid id PK
    uuid tenantId FK
    string normalizedPhone "E.164 digits"
    string waIdentity "9715..@c.us"
    string fullName
    string email
    string preferredLanguage
    enum status
    string_array tags
    datetime lastInteractionAt
  }
  CustomerPreference {
    uuid id PK
    uuid tenantId FK
    uuid customerId FK
    string key
    string value
    float confidence
    enum source
  }
  CustomerMemory {
    uuid id PK
    uuid tenantId FK
    uuid customerId FK
    enum kind
    string content
    string provenance
    enum source
    float confidence
    int importance
    datetime expiresAt
  }
  WhatsAppSession {
    uuid id PK
    uuid tenantId FK
    enum provider
    string externalId
    enum status
    string phoneNumber
  }
  Conversation {
    uuid id PK
    uuid tenantId FK
    uuid customerId FK
    uuid sessionId FK
    enum status
    string language
    string threadId UK "langgraph thread"
    uuid assignedUserId FK
    datetime lastMessageAt
  }
  Message {
    uuid id PK
    uuid tenantId FK
    uuid conversationId FK
    enum direction
    enum senderType
    string externalId "provider id, UK per tenant"
    enum type
    string body
    enum status
    json raw
  }
```

Key constraints that carry security weight:

- `Customer @@unique([tenantId, normalizedPhone])` - one identity per tenant, and
  the lookup key is always the normalized form produced by the backend.
- `Message @@unique([tenantId, externalId])` - the idempotency backbone for webhooks.
- `WebhookEvent @@unique([dedupeKey])` - replay protection independent of provider.
- `Conversation @@unique([tenantId, threadId])` - one LangGraph thread per conversation,
  so checkpoints can never bleed across customers.

## Phase 2-3 (conversations, webhooks)

Already present: `Message`, `WebhookEvent`, `Conversation`, `WhatsAppSession`.
Additions: `ConversationEvent` (audit of status transitions, takeover/return),
`RateLimitBucket` (only if Redis is not the sole store).

## Phase 7 (commerce, from the platform side)

```mermaid
erDiagram
  Customer ||--o{ Order : places
  Order ||--o{ OrderItem : contains
  Product ||--o{ OrderItem : "referenced by"
  ProductCategory ||--o{ Product : groups
  Customer ||--o{ SupportTicket : raises
  Customer ||--o{ Complaint : files
  Order ||--o{ RefundRequest : "may have"
  RefundRequest ||--o{ HumanApproval : "requires"
  Conversation ||--o{ SupportTicket : "may open"
```

`Order`/`OrderItem`/`Product` mirror the Medusa catalogue and orders (see ADR-002):
ids are Medusa ids stored as `externalId`, with a local mirror row so the AI can
query cheaply without hammering the commerce API, and a sync timestamp for staleness.

## Phase 6 (knowledge)

`KnowledgeDocument` (id, tenantId, title, category, mimeType, sizeBytes, checksum,
version, status, uploadedBy, storageKey, deletedAt) and `KnowledgeChunk`
(id, documentId, tenantId, ordinal, content, tokens, qdrantPointId, embeddingModel,
contentHash). The relational row is the source of truth; Qdrant holds vectors keyed
by `qdrantPointId`, so a re-index is a delete-and-rewrite of vectors, never a data loss.

## Phase 4/8/9 (agent execution, approvals, audit)

- `AgentExecution` (conversationId, threadId, intent, plan, model, provider, tokensIn,
  tokensOut, costUsd, latencyMs, outcome, traceId) - the join key to Langfuse.
- `ToolExecution` (agentExecutionId, toolName, risk, argsRedacted, resultStatus, latencyMs).
- `HumanApproval` (action, resourceType, resourceId, amount, requestedByExecutionId,
  approvedByUserId, decision, decidedAt, expiresAt) - approval is tied to one action
  on one resource; there is no "approve all" row.
- `AuditLog` exists in Phase 1 and is written by every privileged service today.

## Row-Level Security plan

Application-level scoping (every query filtered by `tenantId` resolved by `TenantGuard`)
is implemented in Phase 1. In Phase 8 we add Postgres RLS as a **second** layer:

```sql
ALTER TABLE "Customer" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "Customer"
  USING ("tenantId" = current_setting('app.tenant_id', true)::uuid);
```

The API then runs as a non-superuser role and sets `app.tenant_id` per transaction.
RLS is defence-in-depth: it catches a forgotten `where`, it never replaces it.
