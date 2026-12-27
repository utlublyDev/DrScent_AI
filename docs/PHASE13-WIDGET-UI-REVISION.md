# Phase 13 revision — match the Golden Collections widget UX

Reference: https://ae.goldencollections.net/ (competitor). Match its
interaction pattern and polish, in Dr. Scent branding. Do NOT copy their
copy, assets, or code. Agent/backend remain FROZEN — UI only, integrate
with the existing /api/v1/webchat/* API. If the API lacks something,
stop and report; do not patch the backend.

## What is different today (fix these)
Current widget: corner chat panel, greeting + service chips (Track my
order / Talk to a human), Track/Link WhatsApp toggles visible in the main
surface. It reads as customer-service chat. Golden Collections reads as a
shopping assistant. Hossam wants the shopping-assistant experience.

## Target UX
1. Entry: delayed bottom-center pill with sparkle icon, "Shop Best
   Sellers" (AR equivalent in Arabic mode). Appears a few seconds after
   load, dismissible, does not cover mobile checkout/cart actions.
2. Clicking the pill opens a side panel AND auto-sends the best-sellers
   prompt (visible as the user's first message), so the first thing the
   customer sees is products, not an empty chat. No name/email/phone gate.
3. Panel: clean header (Dr. Scent AI + close), message stream, composer
   pinned at bottom. Remove Track/Link toggles from the main surface —
   move order tracking / WhatsApp linking / human handoff into a small
   menu or secondary chips so shopping stays primary.
4. Product cards are the hero: image, title, price (market currency),
   Add to Cart button using variantId via the existing Medusa cart flow.
   Cards render in a horizontal scroll row / grid inside the panel,
   matching the polish of the reference. Out-of-stock state handled.
5. Follow-up chips under each agent reply (from API chips), tap = send.
   Starter chips are shopping-led: Best sellers, Diffusers for living
   room, Perfume as a gift, Today's offers.
6. Fast feel: typing indicator immediately on send, optimistic user
   bubble, streamed reply rendered without layout jump, session/history
   resume on reload and navigation, dedupe by message id.
7. Bilingual EN/AR with full RTL flip tied to the site language switch.
8. Keep everything Phase 13 already required: human handoff states,
   email/phone OTP flows (in menu), SSE reconnect, mobile full-screen
   sheet, accessibility, Dr. Scent design system (premium, not generic).

## Acceptance (real browser on localhost:3100)
- Pill appears bottom-center after delay; click -> panel opens, best
  sellers prompt auto-sent, agent reply with product cards renders.
- Add to Cart from a card lands in the real cart drawer with correct
  variant/price.
- Follow-up chip tap sends and gets a reply with cards.
- Arabic mode: pill + panel RTL, AR prompt/reply, cards correct.
- Track order / Link WhatsApp / Talk to human still reachable from menu.
- No changes in ~/DrScent_AI. Storefront build/lint/typecheck green.
- Report proven vs open with screenshots described.
