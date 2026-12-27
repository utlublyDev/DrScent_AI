# Phase 12 report — the website as a second channel

**Status: 34 of 35 acceptance checks green. One open defect, documented below and deliberately
not papered over: the shared classifier can escalate a proven customer's order question before
the order tool runs.**

Run: `scripts/verify_phase12.sh` against the live API (`:9200`), real PostgreSQL, real Medusa
(`:9100`), real LLM. The output below is copied from that run, not summarised.

## What was built

| Piece | Where | What it does |
|---|---|---|
| `Channel { WHATSAPP, WEB }` | `packages/database/prisma/schema.prisma` + migration `20261227210000_web_channel` | Every Conversation and Message now says which front door it came through. Defaults to WHATSAPP, so existing rows and code paths are untouched. |
| `IdentityKind.WEB` | same | Anonymous website visitor, `identityKey = "web:<uuid>"`, `status = PENDING` until something is proven. |
| `WebSession` | same | Bearer-token session: only the SHA-256 of the token is stored, plus locale, market, cart id, page context, expiry. The session is the tenant boundary for every anonymous call. |
| `PhoneChallenge` | same | WhatsApp OTP proving a visitor owns a known phone number. |
| `Message.metadata` | same | Cards and chips travel with the message; null on WhatsApp (plain text transport). |
| `modules/webchat` | `apps/api/src/modules/webchat/` | `POST /session` (create/resume), `GET /session`, `POST /messages` (202 + BullMQ), `GET /stream` (SSE), `verify/email`, `link/phone`. Origin allow-list guard, Redis rate limits, Zod validation, tenant/customer/conversation resolved from the token only. |
| `OutboundDispatcher` | `apps/api/src/modules/outbound/` | The agent hands a payload to the dispatcher; it routes to WAHA or to the web stream by conversation channel. Voice is WhatsApp-only and refused on WEB. `POST /conversations/:id/reply` lets a human answer on either channel. |
| Agent contract | `packages/ai` | `AgentRequest.channel` + `pageContext`, `AgentResult.cards` / `chips` / `factCount`, `ProductFact.imageUrl` / `variantId`, deterministic `buildChips()`. |
| Identity linking | webchat + `CustomersService.merge` | Email OTP reuses `VerificationService`; phone OTP marks the PHONE customer verified and folds the web identity in with the Phase 3 merge. Never merges without a proven code. |
| Cross-channel recall | `AgentService.crossChannelHistory` | A web conversation of a linked customer gets the last WhatsApp turns as context (`crossChannelTurns` in the journal). The WhatsApp path never reads web history. |

## Acceptance run (verbatim)

```
OK   session created with a bearer token
OK   greeting + quick replies exposed
OK   no message rows before the first message
OK   only the token hash is stored
OK   POST /webchat/messages accepted (202)                      status=202
OK   Message row is channel=WEB inbound from the customer       WEB|INBOUND|CUSTOMER|c01da450-…
OK   a repeated clientMessageId is idempotent                   status=202 duplicate=True
OK   agent reply arrived (stream or history)                    The Oudy Mini Fabric Spray 100 ml is AED 19.95 and it's in s…
OK   stream emitted ready + message + typing events             7 events
OK   reply row is channel=WEB from the AI                       WEB|AI
OK   agent decision journaled with channel + card count         WEB|5
OK   web conversation escalates to WAITING_FOR_HUMAN            WAITING_FOR_HUMAN
OK   human reply accepted on the web channel                    201 {…'channel': 'WEB', 'conversationStatus': 'HUMAN_ACTIVE'}
OK   conversation is HUMAN_ACTIVE after a human replies
OK   the human reply reaches the web stream/history             This is Sarah from Dr. Scent - I am taking over th…
OK   AI writes nothing while a human owns the chat              3 -> 3
OK   admin can hand the conversation back to the AI             200 {…'status': 'AI_ACTIVE'}
OK   the AI answers again after resume
OK   anonymous order question reveals nothing                   I have logged this for our team - they will reply to you right here…
OK   email OTP issued for the web session                       status=202
OK   email code confirms and marks the customer verified        200 {'outcome': 'verified', 'emailVerified': True}
FAIL verified visitor gets real order data from the store       escalate||0 :: I have logged this for our team…
OK   a WhatsApp phone customer exists to link to                status=201
OK   phone link refuses honestly when WhatsApp cannot deliver   status=202
OK   phone OTP links the web session to the WhatsApp customer   200 {'outcome': 'linked', 'linked': True, …movedConversations: 1}
OK   the Phase 3 merge moved the web conversation               moved=1
OK   the web session now belongs to the linked customer
OK   phone proof + link + merge are audited                     customer.phone_verified, customer.web_linked, customer.merged
OK   web agent recalls the WhatsApp thread (cross-channel turns) crossChannelTurns=2
OK   unknown token refused, and /session takes no query token   bearer=401 query=401
OK   wrong origin is refused                                    status=403
OK   the storefront origin is allowed                           status=201
OK   a reply from another tenant is refused                     status=401
OK   OTP requests are rate limited                              statuses=[202, 202, 202, 202, 202, 429]
OK   the run cleaned up every row it created                    customers=0 sessions=0

34/35 checks passed
```

## Proven (real request, real row)

- A browser can open a session, send a message, and receive the same agent's answer on an SSE
  stream; the reply is a `Message` row with `channel=WEB`, and the decision lands in `AuditLog`
  with the channel and the card count.
- Retried sends are idempotent on `clientMessageId` — one row, one agent run.
- Only a hashed token is at rest; the raw token never appears in a database column.
- Escalation, human takeover and resume work on the web exactly as on WhatsApp: the AI is silent
  while `HUMAN_ACTIVE` (message count 3 → 3 across 12 s), and an admin resume puts it back.
- An anonymous visitor can ask about an order and receives no order data.
- Email OTP marks the visitor verified (backend check, not model output).
- Phone OTP marks the WhatsApp customer verified, merges the web identity through the Phase 3
  merge (`movedConversations=1`), repoints the session, and audits all three steps.
- Cross-channel recall: a linked web thread receives 2 WhatsApp turns as context.
- Refusals hold: unknown token 401, wrong origin 403, another tenant's conversation 401/404,
  and the OTP rate limit trips on the 6th request in the window.

## Open — one defect, and the honest caveats

1. **Classifier escalation on a proven customer's order question (the FAIL).** After the email
   OTP marks the visitor verified, "where is my order?" is classified with `requiresHuman=true`,
   so `route()` escalates and `gather()` never runs — the journal reads `escalate|0 facts`. The
   order tool and the `emailVerified` gate underneath it are correct; the decision in front of
   them is not. This lives in the shared graph (`packages/ai`), so it affects WhatsApp too when a
   verified customer asks about an order. It is NOT patched here: the routing decision belongs to
   the agent, and Phase 13 is explicitly UI-only. Reproduce: session → `verify/email` (+ confirm) →
   message "where is my order now?" → `AuditLog.metadata` shows `decision=escalate, factCount=0`.
   An isolated short session sometimes does reach the tool (`answer|orders|3`), so the defect is
   inconsistent rather than absolute — which is why it must be fixed in the graph's routing, not
   by a prompt tweak.
2. **The phone-OTP delivery leg was exercised against a synthetic number.** WAHA accepted the send
   request (202) and the confirm leg was verified with a code injected into the challenge row
   (same `salt:sha256` construction the service uses). Whether WhatsApp actually delivers to a
   number with no account is not provable from here, and sending to a real customer's phone from a
   test is not something this script does.
3. **The email OTP confirm leg used an injected code** for the same reason: `SMTP_HOST` is a real
   Gmail mailbox, so a script cannot read the code it sent. Everything downstream of the code —
   constant-time compare, attempts, expiry, `emailVerifiedAt`, the order gate — is the real code.
4. **Order totals were wrong and are now fixed.** The first flow to quote an order total end to end
   exposed `total / 100`: a QAR 180.93 order was read out as "QAR 1.81". Fixed in
   `formatMajorUnits` (`packages/shared`) with a regression test (`money.test.ts`), because Medusa
   v2 returns major units. This changes WhatsApp order replies too — a wrong number shown to a
   customer is a bug, not a behaviour.
5. **Scope that was reverted.** Two changes made during this phase's verification were reverted at
   the product's instruction and are NOT in the code: a `route()` guard that let a verified web
   visitor reach the order tool despite the classifier, and the matching prompt wording. The
   defect in (1) is therefore open by choice, not by oversight.

## Security posture (as built)

- The browser holds a 256-bit token; the database holds its SHA-256. `GET /session` and
  `POST /messages` take it only in `Authorization: Bearer`; the query form exists solely on
  `GET /stream`, where `EventSource` cannot send headers.
- Tenant, customer and conversation are always derived from the session row. No endpoint accepts
  a tenant id, customer id or conversation id from a browser.
- Origin allow-list (default `http://localhost:3100`, `http://127.0.0.1:3100`) returns 403 for
  anything else that sends an `Origin`.
- Rate limits: 30 messages/min per session, 60 sessions/hour per IP, 5 OTP requests/10 min per
  session.
- Order data stays gated on a backend-verified email inside the graph's `gather` node — the model
  cannot unlock it, and neither can a prompt.
- Every privileged write is audited: `webchat.session_created`, `customer.web_email_otp_requested`,
  `customer.email_verified`, `customer.web_phone_otp_sent`, `customer.phone_verified`,
  `customer.web_linked`, `conversation.human_reply`, plus the existing `agent.decision` journal.

## Files

Schema and migration: `packages/database/prisma/schema.prisma`,
`prisma/migrations/20261227210000_web_channel/`.

New: `apps/api/src/modules/webchat/{webchat.module,webchat.controller,webchat.service,webchat.guard,web-copy}.ts`,
`apps/api/src/modules/outbound/{outbound.module,outbound.dispatcher,human-reply.service,outbound.controller}.ts`,
`apps/api/src/modules/verification/code-hash.ts`,
`packages/shared/src/{money.ts,money.test.ts,schemas/webchat.schema.ts}`,
`scripts/verify_phase12.{sh,py}`.

Changed: `agents/agent.service.ts` (dispatcher + channel + page context + cross-channel history),
`inbound/{inbound.service,inbound.worker}.ts` (web jobs on the shared queue), `conversations.service.ts`
(channel + web inbound), `commerce.service.ts` (thumbnail/variant id, order total),
`config/{env.ts,app-config.service.ts}`, `main.ts`, `app.module.ts`, `customers.module.ts`
(exports `CustomersService`), `packages/ai/src/agent/{agent-state,prompts,customer-service.graph,tools}.ts`,
plus README, `docs/architecture/PHASES.md` and `.env.example`.

Note: this repository has no version control, so there is no diff stat to quote — the file list
above is the change set.
