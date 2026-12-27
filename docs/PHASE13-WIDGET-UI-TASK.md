# Phase 13 — Storefront chat widget UI (task brief for Hermes)

## Hard rule: integrate, do not change the agent
- The AI agent is FROZEN. Do not modify anything in ~/DrScent_AI except:
  (a) reverting your unauthorized graph/prompt routing changes (#2, #3 from
  your last report), and (b) writing docs/PHASE12-REPORT.md with the true
  34/35 result and the classifier-escalation defect as the open item.
- Keep #1 (web verified = ACTIVE || emailVerified) and #4 (order total fix
  + regression test). Keep query tokens only on /stream.
- All new work is UI in the storefront (Next.js, localhost:3100).
- If the webchat API is missing something the UI needs, STOP and report the
  gap. Do not patch the backend to fit the UI without approval.
- Do not touch .env or secrets in either repo. Document any new env var in
  .env.example only.

## API you integrate with (already built, Phase 12, agent API :9200)
Base: NEXT_PUBLIC_WEBCHAT_API_URL (default http://localhost:9200)
- POST /api/v1/webchat/session — create/resume, returns token, history,
  greeting, chips, identity state
- GET  /api/v1/webchat/session — history (Authorization: Bearer <token>)
- POST /api/v1/webchat/messages — 202, clientMessageId UUID for idempotency
- GET  /api/v1/webchat/stream?token= — SSE: ready/message/status/typing
- POST /api/v1/webchat/verify/email (+ /confirm) — email OTP
- POST /api/v1/webchat/link/phone (+ /confirm) — WhatsApp phone OTP link
Read the controller/service in ~/DrScent_AI/apps/api/src/modules/webchat/
and the shared Zod schemas for exact request/response shapes. The browser
never sends tenant/customer/conversation ids. No admin key in the browser.

## Build (storefront only)
1. Floating pill (bottom corner, RTL-aware) labeled clearly as chat/AI
   consultant in EN + AR — not a vague "Shop Best Sellers". Opens a panel;
   does not auto-send any message on open.
2. Panel: header (Dr. Scent consultant, online/human status), message list,
   composer, typing indicator from SSE, status states (AI / waiting for
   human / human active) rendered honestly.
3. Session: create on first open, token in localStorage, resume + history
   on reload and across pages. Send page context (path, product handle if
   on a product page, locale, market/currency, Medusa cart id if available)
   with session/message as the API accepts.
4. Render structured replies: text, product cards (image, title, price,
   Add to Cart using variantId through the storefront's existing Medusa
   cart flow — reuse it, do not build a second cart), and chips (tap =
   send that message).
5. Bilingual: full EN/AR UI strings, RTL layout flip with the site's
   existing language switch, Arabic-Indic vs Western numerals consistent
   with the rest of the storefront.
6. Identity flows in-panel: "Track my order" -> email OTP entry; "Link
   WhatsApp" -> phone + code entry. Clear success/failure states, resend
   with cooldown, never show raw API errors.
7. Human handoff: when status is WAITING_FOR_HUMAN / HUMAN_ACTIVE show it;
   human replies arriving on the stream render as staff messages.
   "Continue on WhatsApp" link if the API/storefront config provides the
   number; otherwise omit rather than invent one.
8. Resilience: SSE reconnect with backoff + history refetch on reconnect
   (no duplicate messages — dedupe by message id), offline/error banner
   with retry, send disabled while a send is in flight, optimistic user
   bubble reconciled with the server row.
9. Mobile: full-screen sheet on small screens, safe-area padding, keyboard
   does not cover composer. Desktop: ~400px panel. Accessible: focus trap,
   Esc to close, aria labels, sufficient contrast, respects reduced motion.
10. Match the storefront's existing design system (fonts, colors, radius).
    Premium, calm, scent-brand feel — no generic blue chatbot look.

## Acceptance (real browser, real rows — not "it compiles")
- Open widget on :3100, send EN question, agent reply + product card render
  from the stream; Add to Cart from a card lands in the real cart drawer.
- Switch site to Arabic: widget flips RTL, AR question gets AR reply.
- Reload page: history restored, no duplicates. Navigate Shop -> product:
  session persists, page context updates.
- Email OTP flow completes in-panel; order question after verification
  behaves as the API dictates (known classifier defect may escalate —
  report it, do not patch the agent).
- Escalate to human; reply via POST /conversations/:id/reply appears in
  the panel as staff; AI stays silent while HUMAN_ACTIVE.
- Kill/restart the agent API: widget shows reconnecting state and recovers
  without losing or duplicating messages.
- Storefront typecheck/lint/build green; no changes in ~/DrScent_AI beyond
  the two allowed items above (show the diff stat in your report).
- Write the report (proven vs open) where the storefront keeps its docs,
  and summarize for Hossam.
