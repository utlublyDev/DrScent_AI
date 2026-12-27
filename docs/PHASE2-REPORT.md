# Phase 2 report - WhatsApp integration

Date: 2026-12-27 · Scope: WhatsApp provider abstraction, webhook gateway, idempotency,
queue + worker, message persistence, identity classification, human takeover.
Status: **complete and verified against a real, paired WhatsApp session.**

## 1. What was implemented

```
packages/whatsapp/
  src/types.ts                                 provider-neutral types + typed errors
  src/interfaces/whatsapp-provider.interface.ts WHATSAPP_PROVIDER token + contract
  src/providers/waha/waha.provider.ts          HMAC verify, payload parse, send, sessions
  src/providers/waha/waha.schemas.ts            Zod schemas for WAHA envelopes
  src/providers/meta/meta-cloud.provider.ts     Meta Cloud adapter - interface parity, fails loudly

apps/api/src/modules/
  whatsapp/    SessionsService (session<->tenant binding), WhatsappService (send + persist),
               WhatsappController (sessions, messages, webhooks/wire)
  webhooks/    WebhooksController (public, signature-authenticated), WebhooksService
               (verify -> rate limit -> parse -> dedupe -> enqueue)
  inbound/     InboundService (identity, conversation, message, takeover, reconciliation),
               InboundWorker (BullMQ worker)
  conversations/ ConversationsService (lifecycle, idempotent message append)
apps/api/src/common/queue/queue.module.ts      BullMQ queue on its own Redis connection
```

Schema (migration `20261227132000_whatsapp_phase2`): `IdentityKind` enum and
`Customer.identityKey` (unique per tenant) + nullable `normalizedPhone`, because a
WhatsApp sender can be a phone number **or** a privacy id (`@lid`), and only the
phone form may be trusted for transactional work.

## 2. Request path as built

```
WAHA (paired session, WORKING)
  -> POST /api/v1/webhooks/waha   HMAC-SHA512 over raw body (fails closed, 401)
  -> rate limit (Redis INCR per session/minute, 429 over limit)
  -> parse to a NormalizedEvent (provider-neutral)
  -> INSERT WebhookEvent (dedupeKey unique)  -> duplicate returns 200, no reprocessing
  -> enqueue job (jobId = event uuid)
  -> worker: re-parse stored payload -> resolve session -> resolve customer identity
     -> get/create conversation -> INSERT Message (unique tenantId+externalId)
     -> classify: fromMe => OUTBOUND/AGENT + HUMAN_ACTIVE
                  LID or PENDING customer => WAITING_FOR_HUMAN
  -> event marked PROCESSED
```

## 3. Tests executed (`make verify-phase2`, 20/20)

| Check | Result |
|-------|--------|
| provider session endpoint returns the live session | 200, provider=WAHA |
| bound session row exists / provider reports WORKING | 1 bound, 1 live, WORKING |
| unsigned webhook | 401 |
| tampered HMAC | 401 |
| correctly signed webhook | 202 accepted |
| worker processes it | PROCESSED |
| replay of the same event | 200 duplicate |
| rows after replay | 1 webhook row, 1 message row |
| BullMQ completed jobs | 11 |
| phone sender classified | PHONE / PENDING |
| `@lid` sender classified | LID / PENDING / tag unverified-identity |
| `@lid` conversation routing | WAITING_FOR_HUMAN |
| `fromMe` message | OUTBOUND / AGENT and conversation HUMAN_ACTIVE |
| outbound to a non-customer chat | 400 UNKNOWN_RECIPIENT (no unsolicited sends) |
| outbound with invalid chatId | 400 |
| probe rows cleaned | 0 left |

Live end-to-end proof (real WhatsApp, not a replay):
- a message sent through `POST /api/v1/whatsapp/messages` was delivered by WAHA to the
  paired account and echoed back as a real `message.any` webhook, which the platform
  verified, queued, and stored as an OUTBOUND/AGENT message;
- a real `session.status` webhook arrived when the session was updated and updated the
  `WhatsAppSession` row;
- 7 real events were processed with 0 failures after a restart, and a startup
  reconciliation re-queued the 3 that had been stranded by an earlier bug.

Regression: phase-1 acceptance 22/22, hardening 26/26, unit tests 5/5 - all still green.

## 4. Defects found and fixed during Phase 2

1. **WAHA's own `dns:` override broke `host.docker.internal`.** The vendor compose suggestion
   `dns: 1.1.1.1 / 8.8.8.8` bypasses Docker's embedded resolver, which is what resolves
   `host.docker.internal`, so every webhook silently failed to connect. Removed the override
   and added `extra_hosts: host.docker.internal:host-gateway` in `~/waha-stack`.
2. **Session update is `PUT /api/sessions/{name}`, not `POST`.** The docs table says POST;
   the API answers 404 and its own error text says "Use PUT to update it".
3. **BullMQ rejects `:` in custom job ids.** `jobId` was the dedupe key (`waha:evt_...`), so
   `queue.add` threw *after* the webhook row was inserted: events were stored but never queued.
   Job ids are now the event UUID, and a duplicate delivery re-queues an event that is still
   `RECEIVED` instead of leaving it stranded.
4. **`me: { "": null }` in real payloads was rejected** by the envelope schema (400 on a
   legitimate event). `me`/`engine`/`metadata`/`environment`/`payload` are now nullish.
5. **`enableOfflineQueue: false` + `lazyConnect` broke the first command after boot** -
   the rate-limit `INCR` threw "Stream isn't writeable...". Offline queue enabled and a
   `ready()` helper connects on first use.
6. **Concurrent duplicate customer create could surface as a 500** (unique violation instead
   of 409) once the identity key changed; P2002 is now translated to 409.

## 4b. Fixes found while proving a real send to a second number

7. **WAHA's WEBJS `sendText` returns the message id as an OBJECT**, not the string the docs
   show for other engines (`id: {fromMe, remote, id, _serialized}`). The schema dropped it, so
   outbound rows had `externalId = null` and the echo of our own message could not be deduped -
   the same message appeared twice in the conversation. The id is now unwrapped
   (`_serialized` first) and outbound rows carry the real WhatsApp id, which also means
   `message_ack` events now update our rows (SENT -> DELIVERED -> READ).
8. **A DB race could report a delivered message as a failure.** WhatsApp echoes our own send
   back as `message.any` and that echo regularly arrives *before* our own INSERT, so the insert
   hit the unique index and the API answered 500 while the message had already been delivered.
   Sending now talks to the provider first, then persists idempotently: a storage race can no
   longer be mistaken for a send failure.

## 5. Known limitations

- One session per tenant is assumed (WAHA Core = 1 session). Multi-session routing is designed
  (`WhatsAppSession` rows) but untested with two live sessions.
- Session->tenant binding is automatic for the first session (`WAHA_DEFAULT_TENANT_SLUG`).
  Phase 3 replaces this with an explicit admin provisioning step.
- Media is stored as a URL + metadata, not downloaded and re-hosted. Downloading, virus
  scanning and retention belong to Phase 6 (knowledge/documents).
- No per-conversation serialization yet: the worker runs 4 jobs concurrently and relies on
  idempotent writes. Phase 4 adds a per-conversation lock so a reply is never generated twice.
- Rate limiting is per session per minute at the webhook edge only; outbound sending is not
  yet rate limited (WhatsApp itself will throttle, and Phase 8 adds our own budget).
- No `MetaCloudProvider` implementation yet - the interface exists and fails closed.
- The two live test customers (the business's own number and its `@lid` identity) were left in
  the database as evidence; they are clearly named `Phase 2 self-chat probe` / tagged
  `unverified-identity`. Delete them once you have real traffic.

## 6. Remaining tasks (Phase 3)

Customer 360: profile endpoint (orders, preferences, tickets, conversations), identity
verification flow for `PENDING` customers, and explicit session provisioning for new tenants.
