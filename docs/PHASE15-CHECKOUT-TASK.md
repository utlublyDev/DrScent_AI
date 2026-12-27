# Phase 15 — Checkout like Golden Collections, but better (APPROVED by Hossam 2026-12-28)

Reference findings: docs/CHAT-CHECKOUT-IMPLEMENTATION.md (live test
2026-12-27). Their flow: chat card -> variant picker in chat -> confirm
-> upsell + Checkout chip -> Shopify guest checkout, AED 25 shipping
revealed late, MyFatoorah redirect or COD, agent absent in checkout,
duplicate address fields, pill overlaps buttons.
Goal: same journey in Dr. Scent (Next.js + Medusa + existing agent),
with every weakness fixed. Commit per step. Do not touch .env/secrets;
document new env vars in .env.example only. No real payment credentials:
build provider-ready, prove with Medusa manual/COD + test mode, stop and
report where a real merchant account decision is needed.

## 1. In-chat add-to-cart completion (widget UI)
- Card Add to Cart: multi-variant -> inline picker in card (variant,
  qty stepper, live total, Cancel/Confirm); single variant adds direct.
- Confirm: card flips to "In your cart", confirmation bubble, cart
  badge updates everywhere, NO forced drawer.
- Post-add: upsell card row (same category/curated via existing cards)
  + chips: Checkout / Continue shopping / View cart.
- Free-shipping progress in chat + drawer from real Medusa config:
  "Add AED X more for free delivery" (or quantity rule if configured).

## 2. Honest shipping/payment answers (agent)
- Agent quotes exact shipping fee, free threshold, delivery estimate,
  COD availability per market from Medusa shipping options + config —
  never "calculated at checkout" when the data exists. EN + AR.
- If a market has no real payment provider configured, say what IS
  available (COD/manual) and journal it; never invent Tabby/card.

## 3. Checkout page (storefront + Medusa)
- Guest one-page checkout, no login wall, no duplicate address block.
  UAE form: name, phone (UAE validation), email (optional, for
  tracking), emirate dropdown, area, building/villa, landmark optional.
  Other GCC markets follow their Medusa region rules.
- Shipping methods with price + estimated days BEFORE payment;
  free-shipping threshold visibly applied; totals match drawer/cart
  to the fils (regression test).
- Discount code in drawer AND checkout, validated by Medusa promotions.
- Payments, provider-ready: COD (with fee shown if configured), card
  via one gateway integration behind Medusa payment provider interface
  (test mode), Apple Pay/Google Pay express where gateway supports,
  Tabby/Tamara as documented integration points. STOP before real
  credentials; report exactly which merchant accounts Hossam must open.
- Order summary always visible; loyalty/points line only if real.
- Chat pill available on checkout for help, positioned so it NEVER
  covers Pay/Checkout buttons (360px mobile test). Agent knows cart +
  checkout step context; order questions after purchase work via
  existing verified flow.
- Abandoned checkout: returning visitor pill prompt "Pick up where you
  left off" with cart count; clear-chat privacy option in menu.

## 4. Order confirmation + post-purchase
- Confirmation page + email (Mailpit locally) with order number, items,
  totals, delivery estimate, track-order link into chat verification.
- WhatsApp confirmation only if existing channel supports it without
  messaging real numbers in tests — otherwise report as open.

## Acceptance (real browser + real rows)
- Chat journey: best sellers -> card -> variant picker -> confirm ->
  in-cart state -> upsell -> Checkout chip -> checkout, same cart,
  totals identical in chat/drawer/checkout.
- Guest COD order completes end-to-end locally (Medusa order row,
  confirmation page + Mailpit email). Card path reaches gateway test
  step or documented stop point.
- Agent quotes exact shipping/COD EN + AR; free-shipping progress
  correct at boundary values.
- Mobile 360px: pill never overlaps Pay/Checkout; checkout completable.
- verify_phase12 still 35/35, 20-question set still 18/20+, npm test
  green, storefront build/lint green, separate commits, report
  docs/PHASE15-REPORT.md (proven vs open, merchant-account decisions).

## Pre-step (added 2026-12-28, Hossam's request): Medusa agent skills
Before coding, run: npx skills add medusajs/medusa-agent-skills
Select: storefront-best-practices (checkout/cart patterns),
building-with-medusa (modules/workflows/API routes), and
creating-agents-in-medusa / creating-internal-agents (admin-facing
agent, for the later Medusa Admin copilot). Follow those skills where
they conflict with memory of older Medusa APIs. Security: the internal
agent pattern uses MedusaExec (arbitrary TypeScript, full DB access) —
admin-authenticated routes only under src/api/admin/, never exposed to
customers; our customer agent stays the separate DrScent_AI service.
Report which skills installed and where, in PHASE15-REPORT.md.
