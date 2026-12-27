# Phase 14 — Two backend fixes (APPROVED by Hossam 2026-12-27 22:33 Dubai)

Context: Phase 12 = 34/35, Phase 13 widget + Golden Collections-style
revision done and committed (DrScent_AI 3d0797a, dr-scent-web 2675ac8).
Two known defects remain, both in the shared agent, affecting WhatsApp
and web equally. This phase is the authorized exception to the freeze.
Commit before and after each fix separately. Do not touch .env/secrets.

## Fix A — Curated best sellers / offers (commerce discovery)
Problem: product lookup is keyword-only. "show me your best sellers",
"popular diffuser", "what are today's offers?" return 0 cards and
escalate. The widget currently fakes it: pill says "Shop Best Sellers"
but auto-sends "what are your best selling fabric sprays?" — misleading.
Build:
- A deterministic discovery path in the commerce tool: when intent/query
  is best-sellers/popular/offers (EN + AR patterns, tested), return a
  curated set instead of keyword search: Medusa featured/best-seller
  collection if one exists, else top products by recent order quantity,
  else a configured handle list (env/config, documented in .env.example).
  Offers = products with an active promotion/price reduction, real prices.
- Cards keep imageUrl/variantId/price/stock. Never invent a discount.
- Then update widget copy.ts: bestSellersPrompt becomes the honest
  "show me your best sellers" (AR equivalent), chips likewise; add the
  "Today's offers" chip back.
Acceptance: EN + AR best-sellers and offers questions return real cards
in web widget AND WhatsApp path (tool-level test); keyword search
unchanged; verify scripts green; commit.

## Fix B — Stop over-escalating to a human (Hossam's main complaint)
Problem: the agent keeps redirecting customers to an employee instead of
answering. verify_phase12 check "verified visitor gets real order data"
fails escalate||0 — in a long thread the classifier mislabels the
message and route() escalates before order_status runs. Same defect on
WhatsApp. The classifier is treated as a gatekeeper; it should be an
advisor. Escalation must be the last resort, not the default for
anything it is unsure about.
Policy to implement (deterministic routing first, classifier second):
1. Answer-first intents never escalate on classifier say-so alone:
   product questions, best sellers/offers, price/stock, delivery info,
   verified order status. Route to the matching tool; if the tool
   returns nothing, ask ONE clarifying question with chips — still no
   escalation.
2. Escalate ONLY on: explicit human request, complaint/refund/anger,
   payment dispute, or two consecutive failed attempts to answer the
   same need. Journal which rule fired.
3. Verified order intent (EN + AR patterns, tested) routes to
   order_status before any escalation check. Unverified order questions
   get the verification flow, never data, never a bare escalation.
4. Low classifier confidence => clarifying question, not human.
5. Measure it: add an escalation-rate check to the report — run a fixed
   set of ~20 realistic EN/AR shopping/support questions (list them in
   the report) and show how many the agent answers itself vs escalates.
   Must include verbatim: "What diffuser do you recommend for a living
   room?" — reproduced live 2026-12-27 22:33: agent replied with the
   canned escalation and flipped to WAITING_FOR_HUMAN. After the fix it
   must recommend real diffuser products with cards, no escalation.
   Target: all shopping/order-info questions answered; only the
   complaint/refund/human-request cases escalate.
Acceptance: verify_phase12 = 35/35; the 20-question set passes as above;
complaint-still-escalates and unverified-still-blocked tests; WhatsApp
regression verify scripts green; npm test green; commit.

## Rules
- Small, separate commits per fix with clear messages.
- Update PHASES.md + write docs/PHASE14-REPORT.md (proven vs open).
- If Medusa has no sales/featured data to curate from, STOP and report
  options instead of inventing best sellers.
