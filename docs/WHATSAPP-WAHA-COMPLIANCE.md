# WhatsApp / WAHA compliance guidelines for DrScent_AI
Source: WAHA docs pasted by Hossam 2026-12-28. Applies while WhatsApp
runs on WAHA; Meta Cloud API migration replaces unofficial-session rules
with template/opt-in rules.

## Hard rules
1. Reply only — never initiate a conversation to a new contact.
   Customer starts via wa.me link / website / order. Outbound to an
   existing conversation only in direct response or with explicit
   opt-in (order updates, abandoned cart only if consented).
2. Reply to the exact `from` identifier received, including `@lid`
   addresses — do not resolve/lookup phone numbers to reply.
3. No spam: only relevant, requested content; never bulk/broadcast
   marketing from the WAHA number; one short message to open, no
   multi-message bursts without user reply.
4. Human pacing: seen -> typing -> stop typing -> send, with delay
   scaled to message length + randomness. No fixed-interval sending.
   Quiet hours: do not send 24/7 at machine cadence; cap outbound
   rate per contact and globally, with pauses between batches.
5. Profile hygiene: profile picture, business name, status/about set.
6. Links: HTTPS only, own domain preferred, no previously-flagged or
   shortened-spammy links. No banned/sensitive content.
7. Reports/blocks are existential: a few spam reports (5-10) can ban
   the number. Every outbound flow must be easy to stop (STOP/opt-out
   honored immediately, recorded, never messaged again).

## Error handling (encode in outbound dispatcher)
- Error 463 (reachout timelock): session stays WORKING; do NOT
  restart/logout/re-pair. Pause outreach to new contacts, alert
  admin, resume only after restriction lifts.
- Error 475 (message capping): per-cycle new-contact quota hit; do
  NOT restart/logout/re-pair (does not reset quota). Slow/stop new
  outreach until cycle resets. Watch FIRST_WARNING/SECOND_WARNING
  and pre-emptively throttle.
- Journal 463/475 + warnings in AuditLog with counts; surface in
  admin/health so a human sees restriction state.

## Message processing order (WAHA API)
1. POST /api/sendSeen/
2. POST /api/startTyping/ + wait interval scaled to reply length
3. POST /api/stopTyping/
4. POST /api/sendText (reply to same from/@lid)

## Audit checklist for Hermes
- [ ] Inbound handler replies to exact from incl. @lid (test case)
- [ ] No code path initiates to a never-contacted number
- [ ] Seen/typing/stop-typing sequence + humanized delay present
- [ ] Per-contact + global outbound rate caps + quiet hours config
- [ ] 463/475 handling: pause + alert, no session restart
- [ ] Opt-out (STOP/إيقاف) honored + persisted
- [ ] Profile picture/name/status verified on the number
- [ ] Abandoned-cart/order-update outbound only with recorded opt-in
