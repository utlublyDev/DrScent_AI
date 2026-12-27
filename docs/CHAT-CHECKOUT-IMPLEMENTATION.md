# Golden Collections chat-to-checkout — findings + Dr. Scent implementation

Tested live 2026-12-27 22:48-22:51 Dubai. No personal/payment data
entered, no order placed. Cart left with 1 item in the test browser.

## What they actually do (observed)
Platform: Shopify (product/cart/checkout URL patterns, one-page guest
checkout). AI agent is a third-party widget on top.

Chat journey:
1. Bottom-center pill, rotating labels ("Shop Best Sellers", "Shop with
   AI", contextual). Click -> right-side panel, no navigation, no
   name/email/phone gate. History persists across visits.
2. Ask for a product -> thinking state -> reply + in-chat card (image,
   price AED 52.50, rating, In stock, Add to cart) + quick-reply chips.
3. Add to cart in chat -> variant selector INSIDE chat (size, quantity,
   total, Cancel/Confirm). No page change.
4. Confirm -> NO cart drawer. Chat confirms "added to your cart", card
   flips to "In your cart", header cart badge = 1, upsell carousel
   ("Customers also love") + chips: Checkout / Continue shopping /
   View cart.
5. Ask COD/shipping -> chat answers: COD yes in UAE, cards at checkout,
   2-3 business days, fees "calculated at checkout" (vague; real fee
   AED 25 only revealed at checkout), nudges bundle/free shipping.
6. Ask "checkout here in chat?" -> "Redirecting to checkout..." ->
   standard Shopify checkout. Checkout CANNOT complete in chat.
   Agent disappears entirely on checkout page.
7. Back from checkout -> pill shows "Pick up where you left off!",
   cart/conversation persisted.

Checkout (guest, no login wall):
- Contact email/phone, delivery address (UAE preselected, Emirate
  dropdown), DUPLICATE custom "Full Delivery Address" required block.
- Shipping: one method "Local delivery (UAE) AED 25.00", no time shown.
- Summary: item 52.50 + shipping 25.00 = AED 77.50 total, tax 2.50 incl,
  loyalty "earn 52 points", collapsed discount code.
- Payment: MyFatoorah redirect (default), Cash on Delivery (COD), and
  confusingly "Cash on Delivery (OM)" in UAE checkout. No Apple Pay,
  Shop Pay, Tabby, or Tamara visible.
- Bundle ladder everywhere: Buy 4 Get 1 / 7 Get 2 / 10 Get 3 free;
  free shipping at 5 items; cart drawer progress "Add 4 more...".

Weaknesses to beat: pill overlaps sticky ATC + drawer checkout button;
agent absent in checkout; shipping fee hidden until checkout (~48% of
item price); duplicate address fields; Oman defaults leaking into UAE;
no express wallets/BNPL; no delivery-date estimate; sold-out items in
rails; chat history visible on open (shared-device privacy).

## How to implement in Dr. Scent (Next.js + Medusa + existing agent)
You already have most of this: pill, panel, cards, Add to Cart via
Medusa, chips, session resume, human handoff. Missing pieces, in order:

### 1. In-chat variant + quantity picker (UI only)
Card Add to Cart -> if >1 variant, inline selector in the card
(size/scent, qty stepper, live total, Cancel/Confirm); single variant
adds directly. On confirm: card flips to "In your cart", chat posts a
confirmation bubble, header/pill cart badge updates. No drawer forced.

### 2. Post-add upsell + action chips (UI + agent cards)
After add: agent/UI shows "Customers also love" card row (same category
or curated, via existing product_search/cards) + chips: Checkout /
Continue shopping / View cart. Checkout chip -> storefront checkout
route with cart id preserved; View cart -> drawer.

### 3. Honest shipping/COD answers (agent knowledge)
Agent must quote the REAL fee and time from Medusa shipping options /
store config, not "calculated at checkout": e.g. "Delivery AED X,
free over AED Y, 2-3 business days, COD available." Single source of
truth in config, EN + AR, tested. Show free-shipping progress in cart
drawer AND chat ("Add AED Z more for free delivery").

### 4. Checkout that beats theirs (Medusa)
- Guest checkout, one page, NO duplicate address block. UAE address
  form: name, phone (UAE format), emirate dropdown, area, building/
  villa, optional landmark. Email optional-but-encouraged for tracking.
- Shipping methods with price + estimated days shown BEFORE payment;
  free-shipping threshold applied visibly.
- Payments: card (Stripe/Adyen/MyFatoorah — decide), COD with clear
  fee if any, Apple Pay/Google Pay express, Tabby/Tamara BNPL (GCC
  standard they lack — advantage). Billing = shipping default.
- Discount code in drawer and checkout. Order summary always visible.
- Keep the chat pill available on checkout for help (they lose the
  agent there) — but never cover the Pay button; test mobile overlap.

### 5. Re-engagement
Returning from checkout/abandoned cart: pill prompt "Pick up where you
left off" with cart count; resume conversation. Add privacy guard:
history only after session resume token, clear-chat option in menu.

### 6. Bundle/progress mechanics (optional, if margins allow)
Quantity or spend ladder in cart + chat with progress messaging,
implemented as Medusa promotions (automatic, no code needed), agent
aware of the current threshold from cart context.

### Acceptance tests
- Chat: ask best seller -> card -> variant picker -> confirm -> in-cart
  state + upsell + Checkout chip -> checkout with same cart, totals
  match drawer to the fils.
- Chat quotes exact shipping fee/free threshold/COD correctly EN + AR.
- Guest checkout completable on mobile without account; COD and card
  paths reach payment step; pill never overlaps Pay/Checkout buttons
  (360px viewport test).
- Back from checkout: pill re-engagement + history/cart intact.
