# Phase 16B — WhatsApp agent performance + RAG answers · Report

_Generated 2026-12-28 from the live API (WhatsApp simulated inbound, dry run) + Postgres journal._

## 1. Outcome

| Item | Result |
|---|---|
| 20-question WhatsApp proof (EN + AR, incl. combined price+spec + 2 traps) | **20/20 PASS** |
| Knowledge questions with ≥1 chunk citation | **18/18** (2 traps 0 by design) |
| Combined price + spec questions | **3/3** — live Medusa price **and** the spec in the reply |
| Traps (fabricated model / fragrance) | **2/2 clean** — 0 citations, no invention, no escalation |
| One brain both channels (same question WEB vs WHATSAPP) | 3/3 same planner route + same top chunk id |
| Stuck WAITING_FOR_HUMAN threads | fixed + proven (answered + un-parked; human-owned thread stays silent) |
| WAHA compliance | unchanged — values in §7 |
| `npm test` | 95/95 |
| `verify_phase12` | 35/35 |
| `verify_phase16_knowledge` (web) | 20/20 |

## 2. Diagnosis first — same question WEB vs WHATSAPP

Method: the same question was run on both channels against the live API and the
`agent.decision` journal row was diffed (planner route, factsKind, knowledge_search query,
Qdrant chunk ids/scores, localeUsed, citations). WEB came from a real webchat session;
WHATSAPP from a **simulated inbound** message (row in `Message`, channel WHATSAPP) with
`POST /api/v1/conversations/:id/agent?send=false` — the real WhatsApp agent, dry run, no
WAHA send call (no customer is ever messaged).

Measured on a fresh thread — identical:

| Question | WEB | WHATSAPP |
|---|---|---|
| How many square meters does the DR BIG diffuser cover? | `pattern:knowledge+product` · 5 chunks (0.949 catalog/en) · 800 m² | identical |
| How much is the oudy fabric spray and what are its scent notes | `pattern:knowledge+product` · 5 chunks · AED 19.95 + notes | identical |
| كم متر مربع يغطي جهاز DR BIG؟ | `pattern:knowledge` · 1 chunk ar · 800 م² | identical |

So "one brain, two channels" holds — the retrieval and the answer are shared. The WhatsApp
regression came from the edges of that brain, and each was measured on real WhatsApp threads
(DB + journal):

### 2.1 Planner pattern gaps on real WhatsApp phrasing (root cause #1)

Real messages from the WhatsApp threads were replayed through `planTurn`. Before the fix:

| Message (real WhatsApp phrasing) | Before | After |
|---|---|---|
| `how long warranty` | **policy:delivery** → quoted the delivery fee to a warranty question | knowledge → warranty chunk |
| `how long does the battery last` | **policy:delivery** (bare `how long` in the delivery regex) | knowledge → battery specs |
| `dr big covrage` (typo) | `fallback:answer_first` → "not sure which fragrance…" | knowledge → 800 m² |
| `وش يغطي DR BIG` | `fallback:answer_first` → "no details, connecting a colleague" | knowledge → 800 م² |
| `does it work on 220v` | `fallback:answer_first` | knowledge → honest "no confirmed voltage, which model?" |
| `What products you have for my gym` | `fallback:answer_first` → "no catalogue in front of me, let me connect you" | `pattern:discovery` → real products with prices |
| `What collection you have` | `fallback:answer_first` | `pattern:discovery` → real products with prices |
| `What your selling` | `fallback:answer_first` | `pattern:discovery` |
| `I want device` | `fallback:answer_first` → "devices aren't something I can help with" | `pattern:product` query `diffuser` → real diffusers + prices |
| `انت اقترح لي من الي عندكم` | `pattern:product` (no query → clarifying question) | `pattern:discovery` → real products with prices |
| `هل تقدرو توصلو لقطر` (Gulf dialect) | `fallback:answer_first` → "colleague will check shipping" | `pattern:policy:delivery` → Qatar policy values |

Fixes in `packages/ai/src/agent/plan.ts`: delivery regex no longer matches bare `how long`
(+ Gulf-dialect delivery verbs), knowledge hints cover coverage typos / Arabic `يغطي` /
electrical spec, `device|machine` are product hints mapped to `diffuser`, a new
`pattern:discovery` branch (only when no product noun is named) routes generic "what do you
have?" to the store's real product list (best sellers), and discovery is checked after
knowledge so "what products cover 800 m2" stays a spec question. Tests added in
`plan.test.ts` (4).

### 2.2 Score threshold / lexical gate on typo'd WhatsApp phrasing (root cause #2)

The dense floor (`KNOWLEDGE_MIN_SCORE=0.70`) was not the blocker — the **unknown-entity gate**
was: `covrage`/`warrenty`/`refil` tokens appear in no chunk, so the query was rejected as an
"invented entity" before scoring (0 facts), and the evidence gate compares tokens literally.
Fix: `apps/api/src/modules/knowledge/knowledge-query.ts` — `correctQueryTypos()` (15 spec-word
typo families) applied before the gates; the journal keeps the customer's own wording.
Measured after: `dr big covrage` → 5 chunks, top 0.984 (catalog PDF), reply 800 m².

### 2.3 Arabic → English fallback was dead (root cause #3)

For an Arabic question whose AR chunks are below the floor, the fallback query used to be
`[raw Arabic query, hints, catalogue]`. The English corpus contains no Arabic tokens, so the
unknown-entity gate rejected every English chunk → 0 citations. Also missing AR→EN hints for
`اعبي`, `يغطي`, `فولت`/`كهربا`. Fix: the EN fallback query is built from hints + catalogue +
latin tokens only (`latinTokens`), the gate ignores Arabic tokens when searching the English
corpus (`entityTokensForLocale`), and `packages/ai/src/agent/knowledge.ts` hints were extended
(1 test). Measured: `كيف اعبي الزيت` 0 → 5 citations (`localeUsed=en`, `fallbackToEnglish=true`),
reply in Arabic; `وش يغطي DR BIG` answers from AR chunks (2).

### 2.4 cards/chips stripping left thin text on WhatsApp (root cause #4)

`buildChips()` returns `[]` for non-WEB and cards exist only on the website widget — the
WhatsApp transport is plain text. The product prompt still said "name them briefly … let the
customer pick", which assumes the card shows price/image/sizes; on WhatsApp that produced
names without prices. Fix in `packages/ai/src/agent/prompts.ts`: channel-aware product copy —
for WhatsApp each named product (≤3, or 4 cheap variants) carries name + exact price +
size/variant + stock in the sentence; the best-seller/offer note says the same. Measured:
`I want device` now answers "automatic electric scent diffuser at AED 131.25, in stock … classic
medium diffuser bundle at AED 1548.00" instead of a hand-off.

### 2.5 Stuck WAITING_FOR_HUMAN threads (root cause #5)

Measured in the dev tenant: **46 WEB + 1 WHATSAPP** conversations sat in `WAITING_FOR_HUMAN`;
escalation reasons: WEB — 17 human_request, 13 product_question, 7 product_not_found,
6 policy_question, 2 general_question, 1 order_status; WHATSAPP — 1 human_request. The
product/policy/general ones are false hand-offs from before Phase 14 that no human ever picked
up. Two code causes:
1. `processWebMessage` returned silently on `WAITING_FOR_HUMAN` unconditionally, while WhatsApp
   already re-answered such a thread when no human was in it → the same thread behaved
   differently per channel.
2. `appendInboundMessage` / `appendWebInboundMessage` flipped `WAITING_FOR_HUMAN` → `AI_ACTIVE`
   before the policy check, erasing the "parked" fact (a thread with a human message looked
   like a normal AI thread).
Fix: one rule for both channels — `apps/api/src/modules/inbound/answer-policy.ts`
`mayAiAnswer(status, humanInThread)` (NEW/AI_ACTIVE/WAITING_FOR_CUSTOMER → yes;
WAITING_FOR_HUMAN → yes only when no AGENT message exists; HUMAN_ACTIVE/RESOLVED/CLOSED →
no); both append paths keep `WAITING_FOR_HUMAN`/`HUMAN_ACTIVE` instead of pre-flipping.
Proven live on the web pipeline: a parked thread with no human is answered and un-parks to
`WAITING_FOR_CUSTOMER`; the same thread with an AGENT message stays silent.

### 2.6 Tenant / collection / locale

One tenant (`dr-scent-dev`, id `a4618197-…`) for both channels → one collection
`drscent_knowledge_a4618197_4e7a_4ce0_b8b3_d7aeff42a0fb`: **639 chunks** (376 ar / 263 en;
565 website / 74 catalog PDF). No per-channel collection exists, so there is nothing to
diff. Locale is taken from the classifier's reading of the customer's last message, not the
stored `preferredLanguage` (WhatsApp customers default to `ar` and write English — replies
still come out in the message's language: Q5 `dr big covrage` → `localeUsed=en`, EN reply).

## 3. 20-question WhatsApp proof

`scripts/verify_phase16b_whatsapp.py` (also `make verify-phase16b`) — simulated inbound,
dry run, no sends. Citations = chunks in the `agent.decision` journal.

| # | Loc | Type | Route | Kind | Cites | Used | Top chunk (score / vec / kw) | Verdict |
|---|---|---|---|---|---|---|---|---|
| 1 | en | knowledge | knowledge+product | products | 3 | en | website 1.0 / .831 / 1.0 | PASS |
| 2 | en | knowledge | knowledge | knowledge | 2 | en | website 1.0 / .747 / 1.0 | PASS |
| 3 | en | knowledge | knowledge | knowledge | 2 | en | website 1.0 / .751 / 1.0 | PASS |
| 4 | en | knowledge | knowledge+product | products | 5 | en | catalog 0.949 / .835 / .532 | PASS |
| 5 | en | knowledge (typo) | knowledge | knowledge | 5 | en | catalog 0.984 / .698 / 1.0 | PASS |
| 6 | en | **combined** price+notes | knowledge+product | products | 5 | en | website 1.0 / .887 / 1.0 | PASS — AED 19.95 + agarwood/praline/clove |
| 7 | en | **combined** price+coverage | knowledge+product | products | 5 | en | website 0.976 / .845 / .693 | PASS — AED 525.00 + 80 m² |
| 8 | en | knowledge | knowledge+product | products | 3 | en | catalog 1.0 / .821 / 1.0 | PASS |
| 9 | en | knowledge | knowledge+product | products | 5 | en | website 1.0 / .895 / 1.0 | PASS |
| 10 | en | knowledge | knowledge | knowledge | 5 | en | catalog 0.969 / .793 / .668 | PASS |
| 11 | en | knowledge | knowledge | knowledge | 4 | en | website 0.907 / .668 / 1.0 | PASS |
| 12 | en | knowledge | knowledge | knowledge | 3 | en | website 0.954 / .664 / .885 | PASS |
| 13 | ar | knowledge | knowledge | knowledge | 5 | ar | website 0.984 / .783 / .672 | PASS |
| 14 | ar | knowledge | knowledge | knowledge | 1 | ar | catalog 0.924 / .746 / .367 | PASS |
| 15 | ar | knowledge | knowledge | knowledge | 2 | ar | catalog 1.0 / .731 / 1.0 | PASS |
| 16 | ar | knowledge | knowledge+product | products | 3 | ar | website 0.875 / .745 / .710 | PASS |
| 17 | ar | **combined** price+notes | knowledge+product | products | 5 | en (fallback) | website 1.0 / .855 / 1.0 | PASS — 19.95 درهم + notes, Arabic reply |
| 18 | ar | knowledge | knowledge | knowledge | 5 | ar | catalog 1.0 / .778 / 1.0 | PASS |
| 19 | en | **trap** (Orbital Zero) | knowledge+product | products | **0** | en | — | PASS — no invention, asks which model |
| 20 | ar | **trap** (زيفير) | product | products | **0** | — | — | PASS — asks what they are looking for |

`passed=20/20 · with_citations=18/18 · combined=3/3 · traps_clean=2/2`

WEB parity (same script): the 3 parity questions returned the same `planReason`, the same
`factsKind`, the same citation count and the same top chunk id on both channels.

## 4. Root-cause → commit map

| Commit | What |
|---|---|
| `fix(ai): planner routes WhatsApp dialect/typo/discovery phrasing` | plan.ts delivery/knowledge/product/discovery patterns + knowledge.ts AR→EN hints + prompts.ts WhatsApp product text + tests |
| `fix(knowledge): typo-tolerant query + working AR→EN fallback` | knowledge-query.ts (`correctQueryTypos`, `entityTokensForLocale`, `latinTokens`) wired into knowledge.service.ts + tests |
| `fix(inbound): one answer policy for both channels (stuck WAITING_FOR_HUMAN)` | answer-policy.ts + inbound.service.ts (web + WhatsApp) + conversations.service.ts no pre-flip + tests + test globs |
| `test(phase16b): WhatsApp 20-question proof script` | scripts/verify_phase16b_whatsapp.py + Makefile target |
| `docs(phase16b): report` | this file |

## 5. Verification runs

| Check | Command | Result |
|---|---|---|
| Unit tests | `npm test` | 95/95 pass (new: plan 4, AR hints 1, query normalisation 4, answer-policy 4) |
| Typecheck | `npm run typecheck` | clean |
| WhatsApp 20-question proof | `make verify-phase16b` | 20/20, 18/18 citations, 3/3 combined, 2/2 traps, parity 3/3, stuck-thread checks pass |
| Phase 12 web channel | `python3 scripts/verify_phase12.py` | 35/35 |
| Phase 16 web knowledge proof | `make verify-phase16` | 20/20, traps 2/2 |

## 6. What "answer-first, escalate only human/complaint/refund" means here

No escalation rule was widened. `planTurn` still escalates only on: explicit human request,
complaint / refund / payment dispute / anger, the same need failing twice. Everything the
planner could not place now lands on `answer` (model without data → honest "I don't have that
confirmed, which model?"), never on a hand-off; the 10 phrasing cases in §2.1 that used to fall
through to `answer` now reach their tool (knowledge / product / policy / best sellers).

## 7. Compliance values in force (WAHA compliance unchanged)

Reported live by `GET /api/v1/whatsapp/outbound` at proof time:

- per-contact cap: **6 messages / hour**
- global cap: **10 messages / minute**
- batch pause: **after every 10 sends, 30 s**
- quiet hours: **23:00–07:00 Asia/Dubai**, enabled; a direct reply to an inbound message within
  **180 s** is still allowed; the proof ran inside the window and every dry run was allowed
- typing pacing: 800–7000 ms, 20 chars/s, jitter 0.3; seen → typing → wait → stop typing → send
- restriction pauses: 463 → 60 min fallback, 475 → 360 min fallback, poll 60 s; session never
  restarted
- opt-out (STOP/إيقاف): unchanged, applied before any reply

No WAHA-compliance code was modified in Phase 16B. No message was sent over WhatsApp during
the proof (dry run, `sentMessageId = null` asserted for every question).

## 8. Open owner decisions / observations

1. **Per-contact cap 6/hour** will refuse the 7th AI reply in a long chat within the same hour
   (`RATE_LIMITED_CONTACT`, logged, message not sent → customer silence). No block occurred in
   the logs during this run, but a chatty WhatsApp shopper can hit it — raise
   `WHATSAPP_MAX_PER_CONTACT_PER_HOUR` if longer conversations are expected. Left unchanged
   here to keep WAHA compliance as approved.
2. **3 of 20 questions ran `knowledge+product`** (`warranty on the diffuser machines`,
   `dimensions of the AC VOLTALIA diffuser`, `aroma oil sizes`) — both tools fired because the
   product noun is real; answers were correct and cited. Not a defect.
3. **Voltage spec**: no chunk mentions 220V/plug type, so `does it work on 220v` honestly says
   it has no confirmed detail (no citation). Adding a voltage line to the catalog/website copy
   would make it answerable.
4. **46 stale WEB threads** remain parked in `WAITING_FOR_HUMAN` (17 legitimate human requests,
   29 false hand-offs from before Phase 14). They are no longer silent: the next message from
   each customer is answered and un-parks the thread. The rows themselves were not mutated.
5. **AR→EN fallback** is used for 1 of 8 Arabic questions (Q17 combined oudy) — the rest answer
   from Arabic chunks; reply language stays Arabic.
