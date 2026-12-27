# Phase 3 report - Customer 360

Date: 2026-12-27 · Scope: customer profile, ownership validation, identity
verification, identity merge, explicit session provisioning.
Status: **complete and verified.** `make verify-phase3` -> 31/31.

## 1. What was implemented

```
packages/shared/src/schemas/customer.schema.ts   param/pagination/verify/merge schemas
apps/api/src/modules/customers/
  customers.service.ts   getProfile (360), verify, merge  (+ existing list/create)
  customers.controller.ts GET / :id, :id/conversations, POST :id/verify, :id/merge
apps/api/src/modules/conversations/
  conversations.service.ts   listMessages, listForCustomer
  conversations.controller.ts GET /api/v1/conversations/:id/messages
apps/api/src/modules/whatsapp/
  sessions.service.ts     bindExplicit (replaces the Phase 2 auto-bind shortcut)
  whatsapp.controller.ts  POST /api/v1/whatsapp/sessions/bind
```

No migration was needed: the identity model from Phase 2 already carried
`identityKey` / `identityKind` / nullable `normalizedPhone`.

## 2. Behaviour that matters

**Who is verified, and by whom.** Two different doors:
- an **admin** creating a customer (`POST /api/v1/customers`) is verifying them - the row is
  `ACTIVE` immediately;
- a **stranger** messaging the business is `PENDING` with tag `auto-discovered` (or
  `unverified-identity` for `@lid`), and the conversation is routed to `WAITING_FOR_HUMAN`.
  The AI will not answer transactional questions for a `PENDING` customer.

**Verification** (`POST /customers/:id/verify`, admin key): flips the row to `ACTIVE`, can bind a
confirmed phone number (409 if another customer already owns it), pushes the `human-verified`
tag, writes `customer.verified` to `AuditLog`. Idempotent: verifying twice returns
`alreadyVerified: true`.

**Merge** (`POST /customers/:id/merge`, admin key): folds an unverified identity (typically a
`@lid`) into a verified customer inside one transaction - conversations, memories and
preferences move, conflicting preference keys keep the target's value, the source row is
deleted, and `customer.merged` is audited with the source identity and counts. Refused (409)
when the target is not verified: merging into another guess only moves the guess.

**Profile** (`GET /customers/:id`): identity block (kind, key, wa identity, phone, verified),
stats (conversations, open conversations, messages, preferences, memories), preferences with
confidence and source, recent memories with provenance, recent conversations, and an
`integrations` block that says `not_connected` for commerce and knowledge instead of returning
fake zeroes.

**Ownership**: profile, conversations and messages all resolve `(id, tenantId)` first; an id
belonging to another tenant is indistinguishable from a non-existent one (404). Malformed ids
are rejected at the edge (400) before they reach PostgreSQL.

**Session provisioning**: `POST /api/v1/whatsapp/sessions/bind` attaches a provider session to
the calling tenant; binding a session already owned by another tenant is 409, re-binding the
same tenant is idempotent.

## 3. Tests executed (`make verify-phase3`, 31/31)

| Check | Result |
|-------|--------|
| isolation tenant created / admin-created customer is ACTIVE | 201 / ACTIVE |
| auto-discovered sender becomes a customer | created via signed webhook |
| auto-discovered sender is NOT auto-verified | PENDING |
| GET 360 profile (sections: customer, stats, preferences, memories, recentConversations, integrations) | 200 |
| profile marks commerce as `not_connected` | yes |
| malformed id -> 400 / unknown id -> 404 | 400 / 404 |
| cross-tenant profile read (both directions) | 404 / 404 |
| conversation list + message history + message counts | 200 (n=1) |
| cross-tenant conversation read | 404 |
| verify without admin key | 401 |
| verify PENDING -> ACTIVE | ACTIVE, `alreadyVerified: false` |
| verification audited | 1 row |
| verify is idempotent | `alreadyVerified: true` |
| LID identity created by the inbound path | created |
| merge lid -> verified customer | moved 1 conversation |
| source identity removed / conversations moved / merge audited | 0 rows / 2 conversations / 1 row |
| merge into an unverified target | 409 |
| bind session owned by another tenant | 409 |
| re-bind to the same tenant | 201 (idempotent) |
| probe rows cleaned up | 0 left |

Regression in the same run: phase-1 acceptance green, hardening 26/26, phase 2 20/20, unit 5/5.

## 4. Defect found and fixed

9. **Concurrent first messages from the same new sender failed a job.** Two parallel workers both
   found no customer and both inserted; the loser hit `Customer_tenantId_identityKey_key` and the
   BullMQ job failed (it succeeded on retry, so real traffic only looked like a hiccup in the
   logs). `resolveCustomer` now catches the unique violation and reads back the winner's row.

## 5. Known limitations

- Commerce (orders, returns, refunds) is **not** connected yet: the profile says so explicitly.
  Mirroring the Medusa store at :9100 is Phase 7.
- Customer memory is read-only in the profile; writing/expiring memory is Phase 5.
- Preferences have no admin write endpoint yet (they arrive with the agent's
  `update_customer_preferences` tool in Phase 7).
- Verification is a single admin action; there is no evidence capture (call recording, email
  reply) attached to it beyond the free-text note and the audit row.
- Human users/roles are not enforced yet: `x-admin-key` is the only distinction between
  "platform admin" and "tenant". Per-user auth is Phase 10.

## 6. Next

Phase 4: LangGraph supervisor - intent classification, conversation state, support answers,
tools wired through the security layer. This is the phase that needs the LLM decision
(OpenAI / Gemini / Claude / local Ollama).
