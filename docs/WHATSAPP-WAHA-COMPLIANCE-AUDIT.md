# WhatsApp / WAHA compliance audit — outbound path

Audit of the outbound WhatsApp path in this repo against `docs/WHATSAPP-WAHA-COMPLIANCE.md`
(checklist lines 44-52). Audited 2026-12-28 on the running stack (WAHA 2026.11.1 / NOWEB,
session `session_01mavjsaqqpg0sfbthhxe4vf`).

Legend: **proven** = code path exists and is covered by a test or live check;
**missing** = no implementation; **partial** = some of the item exists, the rest was a gap.

| # | Checklist item | Verdict before audit | Fix commit |
|---|---|---|---|
| 1 | Inbound handler replies to exact `from` incl. `@lid` (test case) | **partial / no test** | `6e39203` |
| 2 | No code path initiates to a never-contacted number | **proven** | — |
| 3 | Seen / typing / stop-typing sequence + humanized delay | **partial** (wrong order, no delay) | `b49e4c4` |
| 4 | Per-contact + global outbound rate caps + quiet hours config | **missing** | `4f4d9af` |
| 5 | 463/475 handling: pause + alert, no session restart | **missing** | `d148dcc` |
| 6 | Opt-out (STOP/إيقاف) honored + persisted | **missing** | `0ddf981` |
| 7 | Profile picture / name / status verified on the number | **manual, not code** | — |
| 8 | Abandoned-cart / order-update outbound only with recorded opt-in | **proven by absence** | — |

---

## 1. Reply to the exact `from`, including `@lid` — fixed (`6e39203`)

**Before:** `normalizeChatId` rewrote `...@lid` to `...@c.us`; `sendToConversation` /
`sendVoiceToConversation` preferred `customer.identityKey` (phone) over `waIdentity`; the
admin `sendText` path (`conversationFor`) could not find a LID customer at all; no test existed.
WAHA's own docs (`send-messages`: "Incoming direct messages usually come from `@lid` - reply to
the same `from`") and the compliance doc rule 2 both require the exact `from`.

**After:**
- `apps/api/src/modules/whatsapp/outbound-address.ts` — `normalizeChatId` preserves `@lid`;
  `resolveOutboundAddress()` addresses `waIdentity` (the last `from` seen) first, phone only as
  fallback; `lid:<digits>` identity keys yield `@lid` (never a fake phone).
- `apps/api/src/modules/whatsapp/whatsapp.service.ts` — `atAddress()` sends to the exact `from`
  and retries once at the phone fallback only on WAHA's measured `500 No LID for user`
  (logged). `conversationFor` also resolves `@lid` via `waIdentity`.
- Tests: `outbound-address.test.ts` (8), in `npm test`.

**Live evidence:** WAHA 2026.11.1 / NOWEB accepted `POST /api/sendText` to a bare
`999000111222333@lid` (201, provider id `true_999000111222333@lid_...`) — the LID route works
on this engine; the phone fallback is a safety net only.

## 2. No initiation to a never-contacted number — proven

- `WhatsappService.sendText` (`whatsapp.service.ts`) resolves an existing customer
  (`conversationFor`) and throws `UNKNOWN_RECIPIENT` otherwise.
- `sendToConversation` / `sendVoiceToConversation` require an existing `Conversation` row
  (`CONVERSATION_NOT_FOUND`).
- `OutboundDispatcher.send` (`outbound.dispatcher.ts`) requires the conversation (owner check).
- Callers: inbound reply path (`inbound.service.ts`) and admin `HumanReplyService`
  (`outbound.controller.ts`, AdminKeyGuard) only. `POST /api/v1/whatsapp/messages` also goes
  through `sendText` and therefore needs an existing conversation/customer.
- Repo-wide grep finds no broadcast / proactive / abandoned-cart sender.

## 3. Seen → typing → humanized wait → stop typing → send — fixed (`b49e4c4`)

**Before:** `inbound.service.ts` sent `sendSeen` before composing (good), started typing, then
`AgentService.replyTo` **sent the message inside the call** and the `finally` stopped typing
afterwards — order was seen → typing → send → stop typing, and there was no delay at all.

**After:**
- `agent.service.ts` `replyTo()` accepts `beforeSend`, awaited immediately before the transport
  send (text and voice).
- `inbound.service.ts` waits the remaining typing time (`remainingTypingMs`), stops typing,
  then lets `replyTo` send. Deterministic replies (OTP copy, email clarification, unclear media)
  go through `sendPacedReply` with the same order; the unclear-media path also sends the read
  receipt it was missing.
- `apps/api/src/modules/whatsapp/human-pacing.ts` — `typingDelayMs()` scales with reply length
  (code points, Arabic-safe), clamps `[WHATSAPP_TYPING_MIN_MS..MAX_MS]`, applies jitter; 5 tests.
- Env: `WHATSAPP_TYPING_{MIN_MS,MAX_MS,CHARS_PER_SECOND,JITTER}`.

## 4. Per-contact + global caps, quiet hours — fixed (`4f4d9af`)

**Before:** nothing. Only inbound webhook rate limiting existed.

**After:** `OutboundGuardService.assertCanSend` (single gate for text + voice) enforces:
- global cap `WHATSAPP_MAX_GLOBAL_PER_MINUTE` (Redis minute counter) → `RATE_LIMITED_GLOBAL`;
- per-contact cap `WHATSAPP_MAX_PER_CONTACT_PER_HOUR` (Redis hourly counter) →
  `RATE_LIMITED_CONTACT`;
- quiet hours `WHATSAPP_QUIET_HOURS_{ENABLED,START_HOUR,END_HOUR}` in the tenant's timezone
  (`Tenant.timezone`, DST-safe via `Intl`), window 23:00–07:00 default. A **direct reply** to an
  inbound message within `WHATSAPP_REPLY_WINDOW_SECONDS` (180 s default) is allowed — the
  customer started the turn; anything else is refused `QUIET_HOURS`;
- batch pause: after every `WHATSAPP_BATCH_SIZE` sends the next send waits
  `WHATSAPP_BATCH_PAUSE_SECONDS` (`wapp:out:batch:pause`).
- `outbound-rules.ts` (`isQuietHour`, `throttledLimit`, bucket helpers) + 5 tests.
- State/config visible at `GET /api/v1/whatsapp/outbound`.

## 5. 463 / 475 pause-and-alert, no session restart — fixed (`d148dcc`)

**Before:** WAHA errors were generic `PROVIDER_ERROR`; nothing parsed timelock/capping state;
no pause, no audit, no surface. `session.status` events dropped the `data` payload.

**After:**
- `packages/whatsapp/src/errors.ts` classifies `server returned error 463`, `475`,
  `FIRST_WARNING` / `SECOND_WARNING`; `WahaProvider.request()` maps them to
  `TIMELOCK_463` / `CAPPING_475` / `ACCOUNT_WARNING`, non-retryable (5 tests).
- `WahaProvider.getReachoutTimelock()` / `getMessageCapping()` call
  `GET /api/sessions/{s}/timelock` and `/capping`; `session.status` WORKING `data.reachoutTimelock`
  / `data.messageCapping` is parsed into the normalized event.
- `OutboundGuardService`:
  - `recordFailure()` on send errors; `applySessionStatus()` on webhook hints; `refresh()`
    every `WHATSAPP_RESTRICTION_POLL_SECONDS` (60 s) for paused/warned sessions.
  - Persists `outboundPausedAt/Until/Reason`, `timelockCount`, `cappingCount`, `warningLevel`
    on `WhatsAppSession` (migration `whatsapp_outbound_restriction`). Pause end =
    `timeEnforcementEnds` / `cycleEnd` when WhatsApp reports it, else
    `WHATSAPP_RESTRICTION_PAUSE_MINUTES` (60) / `WHATSAPP_CAPPING_PAUSE_MINUTES` (360).
  - Journals `whatsapp.restriction.463|475|warning|cleared` in `AuditLog` with running count,
    `pausedUntil`, `source`, `detail`, and raises an `ALERT` error log.
  - `assertCanSend` refuses sends with `OUTBOUND_PAUSED_TIMELOCK_463` /
    `OUTBOUND_PAUSED_CAPPING_475` until the pause ends.
  - `FIRST_WARNING` / `SECOND_WARNING` do not pause: `throttledLimit()` cuts the caps to 75% /
    50% instead (pre-emptive throttle); `CAPPED` pauses as 475.
- **No restart anywhere:** the guard only updates pause fields; no `startSession` /
  `stopSession` / logout / re-pair call exists on any error path. Resume is automatic (WhatsApp
  reports the lift or the pause expires) or admin `POST /api/v1/whatsapp/outbound/resume`,
  which only clears the pause fields and journals `whatsapp.restriction.resumed_by_admin`.
- **Surfaced to a human:** `GET /health` now carries `outbound` (`restricted`, per-session
  `pauseReason`, `pausedUntil`, `timelockCount`, `cappingCount`, `warningLevel`);
  `GET /api/v1/whatsapp/outbound` returns the same plus caps/quiet-hours config.

## 6. Opt-out (STOP / إيقاف) honored + persisted — fixed (`0ddf981`)

**Before:** no opt-out concept in code; `CustomerStatus` had no notion of it.

**After:**
- `Customer.optedOutAt` + `optOutReason` (migration `whatsapp_opt_out`), set once and never
  cleared by traffic.
- `inbound.service.ts`: opt-out is checked right after storing the message and **before** the
  read receipt and any reply — conversation set `CLOSED`, `customer.opted_out` AuditLog row
  written, nothing sent. Any later message from an opted-out customer is stored but never
  answered.
- `OutboundGuardService.assertCanSend` refuses every outbound (AI, OTP, agent, admin) with
  `CUSTOMER_OPTED_OUT` before WAHA is called.
- `apps/api/src/modules/whatsapp/opt-out.ts` — narrow matcher: `stop`, `unsubscribe`,
  `opt out`, `cancel`, `إيقاف`, `أوقف`, `إلغاء`, `إلغاء الاشتراك`, `إيقاف الرسائل`,
  `لا تراسلني`, plus short "stop … messages" forms; Arabic diacritics/alef variants normalized;
  sentences containing "stop" are not matched (6 tests).

## 7. Profile picture / name / status — manual, not code

- Live session `GET /api/sessions/{session}`: `me.pushName = "Hossam Masoud"`,
  `me.id = 971566609086@c.us` — name present.
- WAHA 2026.11.1 exposes no profile-picture/about endpoint (`GET /api/sessions/{s}/profile` →
  404), so this cannot be asserted from code. **Manual check required in the WhatsApp app**:
  profile picture + about/status set. No code commit for this item.

## 8. Abandoned-cart / order-update outbound only with recorded opt-in — proven by absence

- No proactive outbound flow exists in the repo (no abandoned-cart, order-update push or
  broadcast sender; grep confirms). Every WhatsApp send requires an existing conversation and is
  either a reply to inbound or an admin human reply.
- If such a flow is added later it must pass `OutboundGuardService.assertCanSend` (single exit)
  and check `Customer.optedOutAt` / recorded consent (`CustomerMemory.kind = CONSENT` exists
  unused) — the gate is already in the path.

---

## Verification

- `npm run typecheck` — clean; `npm test` — 73 tests pass (was 44): address 8, pacing 5,
  opt-out 6, outbound-rules 5, restriction classification 5.
- `python3 scripts/verify_whatsapp_compliance.py` — 26 live checks passed against the running
  API + Postgres + Redis + signed WAHA webhooks (opt-out persisted + closed + audited + no
  reply; opted-out blocked; 463 pause via `session.status` keeps session `WORKING`; health
  restricted; paused send refused; lift clears pause; FIRST_WARNING warns only; CAPPED pauses
  475; admin resume; per-contact cap trips on the 7th send). The script cleans up every row it
  creates and resets the session's restriction counters.
- Known limitation: the typing-sequence order is covered by unit tests + code path only; a
  live end-to-end check would need a real customer chat.
