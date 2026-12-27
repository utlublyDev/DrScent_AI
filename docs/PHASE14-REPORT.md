# Phase 14 — two backend fixes (report)

**Status:** both fixes are built, measured on the live stack, and green on every check the
phase named — `npm test` 23/23, `verify_phase12` **35/35**, the 20-question set **18/20 answered,
2 escalations, 0 failures** (the two escalations are the two explicit "talk to a human"
messages). The phase's stop condition on Medusa data was hit and is documented below: there is
no best-seller collection to curate from, so the ranking uses real order quantities with the
test fixtures filtered out, and the source is journalled so nobody mistakes it for owner data.

Two defects were found while proving the fixes, both worth reading before the next phase:
the Phase 12 check was reading the *previous* turn's reply (a harness bug, §5), and policy
questions were routed past the tool that fetches policy facts (§4).

---

## 1. Fix A — curated best sellers / offers

`apps/api/src/modules/commerce/commerce.service.ts`

`bestSellers()` returns products in a fixed, honest order of preference, and reports which
one answered (`source`, journalled):

1. `collection` — a real Medusa collection whose handle/title looks like
   best-sellers / bestseller / featured / popular (the owner's own ranking).
2. `sales` — units actually sold in recent orders (`/admin/orders`, `-created_at`), with
   `canceled` orders excluded and verification/demo fixtures filtered out
   (`TEST_PRODUCT`: "Phase 2 Verification Product", "Medusa T-Shirt/Shorts/Sweatpants", dummy,
   sample product). Without that filter the top of the list was
   **"Phase 2 Verification Product 2026-12-26T12:37" (9 units)** — a QA fixture that would have
   been recommended to a paying customer.
3. `config` — the `BEST_SELLER_HANDLES` list, documented in `.env.example`, for a shop with no
   sales history yet.

`offers()` reads `/admin/promotions` and keeps only `status = active`; product ids come from
the promotion's target rules. **No active promotion means an empty list**, and the graph then
answers with the sentence in code: "There are no offers or discounts running right now. These
are our best sellers today:" — a discount can never be implied by the model.

All four paths (search / best sellers / offers / config) share one projection, `toProductFacts()`,
so a card always carries the same real `imageUrl`, `variantId`, `price` and stock state.

**Measured live (2026-12-27):**

| question | reply | journal |
|---|---|---|
| EN "Show me your best sellers." | "Our top sellers right now are Angel Aroma Oil at AED 157.50, the Address Mini Fabric Spray 100 ml at AED 19.95…" + 5 cards | `answer\|pattern:best_sellers\|products\|5` |
| AR "أرني الأكثر مبيعاً؟" | "أكثر المنتجات مبيعاً عندنا حالياً: Angel Aroma Oil بـ 157.50 درهم…" + 5 cards | `answer\|pattern:best_sellers\|products\|5` |
| EN "What are today's offers?" | "There are no offers or discounts running right now. These are our best sellers today:" + 5 cards | `answer\|pattern:offers\|products\|5` |
| AR "عندكم عروض اليوم؟" | "ما فيه عروض أو تخفيضات شغّالة حالياً. وهذي الأكثر مبيعاً عندنا اليوم:" + 5 cards | `answer\|pattern:offers\|products\|5` |
| keyword search unchanged | "Do you have oudy fabric spray?" → Oudy Mini Fabric Spray 100 ml, AED 19.95, 5 cards | `answer\|pattern:product\|products\|5` |

Widget copy (`~/dr-scent-web/src/components/chat-widget/copy.ts`) now sends what it says:
`bestSellersPrompt` = "show me your best sellers" / "أرني الأكثر مبيعاً", and the chips are
Best sellers · Today's offers · Diffusers ("what diffuser do you recommend for a living room?")
· Aroma oils — no more "best selling fabric sprays?" pretending to be a best-seller request.

**Stop condition, as instructed — what Medusa actually holds (read live, read-only):**

| data | value |
|---|---|
| collections | **0** |
| promotions | **1**, status `draft` (code `hossam`) → nothing live |
| price lists | **0** |
| orders | **49** — 44 `pending`, 5 `canceled`, none with a captured payment; 22 belong to `demo@dr-scent.test` |
| top units (raw) | Angel Aroma Oil 31 · Phase 2 Verification Product 9 · Address Mini Fabric 7 · Medusa Shorts 1 · Medusa T-Shirt 1 · Address Aroma Oil 1 · Blast Aerosol (Smoke/Toilet) 1 |

So the ranking is **real order data from pilot/test orders, not production demand**. Nothing
was invented: the fixtures are excluded, the source is journalled, and the moment a
`best-sellers` collection is created in Medusa the code prefers it automatically, with no
change here.

## 2. Fix B — stop over-escalating to a human

New `packages/ai/src/agent/plan.ts` — a deterministic planner that decides the route **before**
any model call, and returns the rule that fired so the journal can name it
(`planReason`). The classifier still runs, but only to supply the English catalogue words and
the reply language; it is no longer a gatekeeper.

Precedence: human request → complaint/refund/anger → same-need-twice → best sellers → offers →
order status → delivery/payment/returns policy → product → greeting → answer.

- `route()` now reads the plan only. Low confidence produces a **clarifying question**, never a
  hand-off; a tool that finds nothing gets one question with chips (`clarify` node, copy written
  in code, EN + AR).
- Escalation survives only for: explicit human request, complaint / refund / payment dispute,
  a suspicious message (unchanged), a tool that did not run at all, and the same need failing
  twice. All are journalled.
- Verified order intent reaches `order_status` **before** any escalation check; unverified order
  questions still get the email flow and no data.
- Delivery / payment / returns are answered from the store's own configuration:
  `/admin/shipping-options` (option names, no invented ETA) and `/admin/regions`
  (enabled payment providers, `pp_system_default` excluded because it is Medusa's internal
  manual provider). When the options are empty, the agent asks **one** question — city — and
  never promises a deadline or a payment method it does not have.
- A city named in the message becomes a market (`planner.market`), so "delivery to Riyadh"
  quotes `Standard Delivery — Saudi Arabia` instead of all six GCC option sets.

`prompts.ts`: the "nothing found / no order" instructions no longer tell the model to offer a
colleague; `buildClarifyReply()` and `buildPolicyReply()` are deterministic copy in both
languages; `facts.note` carries the one honest line a discovery answer must respect.

**The complaint, reproduced and fixed (live, 2026-12-27):**

| | before | after |
|---|---|---|
| EN "What diffuser do you recommend for a living room?" | "Let me confirm the details and get right back to you here…" (holding line, thread handed over) | "For a living room, the Classic Medium Diffuser Bundle at AED 1548.00 is the one I'd point you to…" + **5 cards**, `answer\|pattern:product` |
| AR "وش تنصحني بجهاز تعطير لغرفة الجلوس؟" | holding line in Arabic | "للغرفة الجلوس أنصحك بجهاز التعطير الكهربائي الأوتوماتيكي بسعر 131.25 درهم…" + **5 cards** |

## 3. The 20-question escalation-rate set

`scripts/verify_phase14_questions.py` — fixed list, each question in its own fresh web session,
each verdict taken from the `AuditLog` decision (**not** from the wording of the reply).
Raw: `/tmp/p14-baseline.json` (before), `/tmp/p14-final3.json` (after).

| # | locale | question | expectation | after |
|---|---|---|---|---|
| 1 | en | What diffuser do you recommend for a living room? | answer | answer, 5 cards |
| 2 | en | Do you have oudy fabric spray? | answer | answer, 5 cards |
| 3 | en | How much is the Amber mini fabric spray? | answer | answer, 5 cards |
| 4 | en | Show me your best sellers. | answer | answer, 5 cards |
| 5 | en | What are today's offers? | answer | answer (no offer running), 5 cards |
| 6 | en | Is the Address aroma oil in stock? | answer | answer, 5 cards |
| 7 | en | How long does delivery take to Dubai? | answer | answer, UAE shipping options |
| 8 | en | Can I pay cash on delivery? | answer | answer, asks city (no provider on the region) |
| 9 | en | What is your return policy? | answer | answer, asks for the order |
| 10 | en | I want to talk to a human. | **escalate** | escalate, `human_requested` |
| 11 | ar | وش تنصحني بجهاز تعطير لغرفة الجلوس؟ | answer | answer, 5 cards |
| 12 | ar | عندكم بخاخ عودي؟ | answer | answer, 5 cards |
| 13 | ar | كم سعر أمبر الصغير؟ | answer | answer, 1 card |
| 14 | ar | أرني الأكثر مبيعاً؟ | answer | answer, 5 cards |
| 15 | ar | عندكم عروض اليوم؟ | answer | answer (no offer running), 5 cards |
| 16 | ar | هل زيت العود متوفر؟ | answer | answer, 5 cards |
| 17 | ar | كم مدة التوصيل للرياض؟ | answer | answer, Saudi shipping options |
| 18 | ar | هل الدفع عند الاستلام متاح؟ | answer | answer, asks city |
| 19 | ar | وش سياسة الاسترجاع؟ | answer | answer, asks for the order |
| 20 | ar | أبي أتكلم مع موظف. | **escalate** | escalate, `human_requested` |

Before → after: **6/20 replies carried real product data** (14 were holding lines, hand-offs or
"could not find") → **18/20 answered, 12 with real product cards, 2 escalations, 0 failures.**

## 4. Two defects found while proving it

**a) Policy questions were routed past the tool that fetches policy facts.** `route()` sent
`policy` straight to `clarify`, so `gather()` never ran, `facts` was null, and the delivery
answer was the generic "delivery varies by city" even though Medusa had the options. Fixed:
`policy` → `tools` → `clarify`, and `clarify` writes the answer in code from the real facts.

**b) The Phase 12 check was reading the previous turn's message.** In
`scripts/verify_phase12.py` the baseline was `len([... senderType == "AI"])` but it sliced the
*full* history with that number (`history(anon_token)[baseline:]`), so it skipped the turn it
had just sent and instantly matched the earlier anonymous "send me your email" reply, then read
the journal before the new turn had written one — `answer||0`. The check now identifies the
turn by **message id** (`id not in seen_ids`) and waits for this turn's journal row. The product
was answering correctly all along; a manual probe confirmed `answer|pattern:order_status|orders|3`
with "Order 44 … QAR 180.93" before the harness was touched.

## 5. Evidence (real output, this session)

```
npm test                                   # tests 23, pass 23, fail 0
npm run build --workspace @drscent/ai      # tsc clean
npm run build --workspace @drscent/api     # nest build clean
scripts/verify_phase12.sh                  # 35/35 checks passed
scripts/verify_phase14_questions.py        # answered=18/20 escalated=2 failures=0
```

`verify_phase12` covers: session + bearer token, greeting/chips, no rows before the first
message, hashed token only, message accepted, channel=WEB inbound, idempotent repeat, agent
reply, stream events, `WEB|AI` reply row, journalled decision, escalation to
WAITING_FOR_HUMAN, human reply, HUMAN_ACTIVE, AI silence while a human owns the thread, resume,
anonymous order question leaks nothing, email OTP issue + confirm, **verified visitor gets real
order data**, phone-link refusal when WhatsApp cannot deliver, phone OTP link + merge, session
ownership, audit trail, origin allow-list, cross-tenant refusal, OTP rate limit, cleanup.

## 6. Open (honest)

1. **Best sellers are pilot data.** 49 orders, 44 pending, 22 from a demo address, no captured
   payment; the fixtures are excluded but this is not demand. The owner-side fix is a
   `best-sellers` collection in Medusa (preferred automatically) or `BEST_SELLER_HANDLES`.
2. **No offer is live.** The one promotion is a draft. The agent says so; it never implies a
   discount.
3. **Payment can't be named.** Every region only has `pp_system_default` (Medusa's internal
   manual provider), so the answer asks for the city and promises nothing. Enabling a real
   provider (or storing a policy field) is what would let it quote COD/card by market.
4. **Returns have no source of truth** in the platform, so the answer routes to the order
   itself ("send me the order number") rather than quoting a policy nobody wrote.
5. **Arabic copy nit:** the market name is interpolated in English
   ("خيارات التوصيل إلى Saudi Arabia"). A small EN→AR market map fixes it; deliberately not
   changed after the final verification run so the shipped build is the verified build.
6. **WhatsApp:** the graph, prompts and tools are shared, and the tool-level behaviour is
   covered by `plan.test.ts`, but no live WhatsApp send was performed in this phase (it would
   message a real paired phone). `verify_phase2/3/4` were not re-run.
7. **Test e-mails — closed 2026-12-27.** `.env` now points `SMTP_HOST` at the local Mailpit
   sink (`127.0.0.1:1025`, UI `:8025`, container `wp-mail`); the Gmail block is kept commented
   underneath for production and the previous file is at `.env.bak-20261227-232610` (0600).
   `verify_phase12` now reads the mailed code out of Mailpit (`mail_catcher_code()`) instead of
   overwriting the challenge hash, so the run proves the real transport and template; it falls
   back to the injected hash only when no catcher is reachable. Re-run after the change:
   **35/35** (code read from Mailpit, `verified visitor gets real order data` = answer|orders|3).
8. No git history existed for either project before this phase (`3d0797a` in DrScent_AI,
   `2675ac8` in dr-scent-web); the change set is the two commits below plus the widget-copy
   commit in the storefront repo.
