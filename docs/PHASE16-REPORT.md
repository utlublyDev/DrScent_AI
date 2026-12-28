# Phase 16 — RAG knowledge layer · Report

_Generated 2026-12-28 (UTC) from the live ingest run + live API proof._

## 1. Outcome

| Acceptance item | Result |
|---|---|
| dr-scent.com crawl complete (sitemap 436 URLs, EN+AR) | **436 indexed** — 342 fetched, 91 unchanged-skipped, **3 failed** (named below) |
| Catalog PDF ingested with page citations | **80 pages** (5 text layer, 75 OCR `ara+eng`), **74 chunked pages**, page number on every chunk |
| Chunks in Qdrant (tenant-isolated) | **639 chunks** (website 565 · catalog PDF 74), 768-d `embeddinggemma-2:740m` |
| Payload indexes | `locale`, `category`, `product_handle`, `source`, `kind`, `doc_key`, `tenant_id` (keyword) |
| Ingestion re-run idempotent | second run: **embedded=0, unchanged=639, deleted=0** |
| `knowledge_search` tool + planner routing | live (hybrid dense+BM25 RRF, top-k 5, threshold 0.70, AR→EN fallback, citations journalled) |
| 20-question proof EN+AR incl. 2 traps | **20/20 PASS** · 2/2 traps clean (0 citations, no invention) · 16/18 knowledge rows answered with ≥1 chunk citation |
| Delivery answer corrected (free > AED 100, 48h in-city UAE) | **live from Medusa region metadata** (not model memory) — verified in Q8 + Q15 |
| `verify_phase12` | **35/35 checks passed** |
| `npm test` | **82/82 pass** |

---

## 2. Sources and corpus

### 2.1 Website — dr-scent.com

- Sitemaps: `page-sitemap.xml`, `product_cat-sitemap.xml`, `product-sitemap.xml` (blog excluded) → **436 URLs**.
- Crawler: `scripts/ingest_knowledge.py` — `DrScentKnowledgeBot/1.0`, robots.txt obeyed, `Crawl-delay: 10` honoured, raw HTML + extracted text + URL + `fetched_at` + content hash kept in `data/knowledge/raw/site/` (gitignored).
- Result: **436 indexed**, **431 docs** after empty/noise filtering (en 216 · ar 215):
  - `product` 342 · `page` 53 · `category` 28 · `policy` 8
- Re-runs skip pages whose sitemap `lastmod` is unchanged (91 skipped when resuming after the interrupted first pass; 433 skipped on the clean re-run).

#### The 3 failed URLs (journaled in `data/knowledge/raw/site/index.json`, never retried while `lastmod` stays `2026-12-14T09:…`)

| # | URL | Error |
|---|---|---|
| 1 | `https://dr-scent.com/ar/shop/aroma/أوشن-بريز/` | `TooManyRedirects: Exceeded 30 redirects` |
| 2 | `https://dr-scent.com/ar/shop/aroma/زيت-الخريف-العطري-الخريفي-170-مل/` | `TooManyRedirects: Exceeded 30 redirects` |
| 3 | `https://dr-scent.com/ar/shop/aroma/زيت-عطري-شتوي-عطري-170-مل/` | `TooManyRedirects: Exceeded 30 redirects` |

All three are Arabic aroma-oil product URLs whose server redirect chain loops. **Root cause (measured 2026-12-28):** the sitemap URL (uppercase percent-encoding) 301s to the lowercase-encoded form, and that lowercase URL **301s to itself** — an infinite self-redirect, so `requests` gives up after 30 hops. Same behaviour on all three. Site-side fix: stop redirecting the lowercase-encoded Arabic slug to itself (or emit the final URL in the sitemap). They are recorded once with their `lastmod`; a `lastmod` change retries them automatically. They do not block the run.

**Crawl robustness added this pass:** per-page `extract_html`/snapshot failures are journaled instead of aborting the run; on re-run, journaled error records (which have no snapshot `file`) are checked before the unchanged-skip branch (previously `KeyError: 'file'`).

### 2.2 Catalog PDF — `data/catalog/drscent-catalog.pdf` (19.6 MB, not committed)

- 80 pages: **5 pages with a real text layer, 75 OCR'd** (`tesseract ara+eng`, 150 dpi, cached by PDF hash in `data/knowledge/raw/pdf/pages.json`).
- **74 pages** produced chunked docs (6 pages skipped: covers/blank/low-word pages), page number + printed page retained as citation metadata.
- OCR caveat: machine specs are mostly OCR text (some digits/noise, e.g. "1SOHx 150Lx 62W mm"); the numbers used by the agent (800 m², 2400 m³, 100 ml, 170/500/1000 ml, dimensions) are the ones present cleanly in the OCR output and are cross-checked against website product pages where both exist.

---

## 3. Chunking, embeddings, Qdrant

| | |
|---|---|
| Chunks | **639** (website 565 · catalog PDF 74) |
| Locale split | en 263 · ar 376 |
| Tokens (cl100k) | min 16 · max 550 · avg **262** (target 420, max 550, overlap 50; product/section boundaries preserved) |
| Chunk id | deterministic UUIDv5 of `doc_key + ordinal`, so unchanged chunks keep their point id |
| Embeddings | `embeddinggemma-2:740m`, 768-d cosine, provider-agnostic OpenAI-compatible endpoint (`127.0.0.1:11434/v1`) |
| Collection | `drscent_knowledge_a4618197_4e7a_4ce0_b8b3_d7aeff42a0fb` (`<prefix><tenantId>` — **one collection per tenant**, tenant isolation is structural) |
| Payload | `doc_key, url, page/printedPage, source, kind, locale, category, product_handle, title, tokens, content_hash, doc_hash, tenant_id, fetched_at` |
| Refresh | hash diff: new/changed chunks embedded, stale chunk ids deleted, unchanged skipped (`--no-embed` for a dry run) |
| Idempotency | 2nd consecutive run → **embedded 0 · unchanged 639 · deleted 0** |

---

## 4. Product linking (reported both ways)

Medusa live catalogue: **69 products** (`/admin/products`). Matching: product-page slug → Medusa handle; Arabic pages via `hreflang=en` alternate URL; English pages fall back to normalised title; PDF pages by title-in-OCR-text.

- **Site product pages matched to Medusa: 104** of 342 product pages (EN+AR pairs).
- **Site product pages NOT in Medusa: 238** (report list capped at 200: 130 ar + 70 en). Mostly:
  - diffuser machines not present in the Medusa dev catalogue (`DR MINI`, `STANDALONE`, `ELEGANT`, `ECO`, `CLASSIC`, `Fresh Drive` car devices, …);
  - site-only ranges (`Car Trash`, `Kitchen Apron`, `Scented Polymer – Flora/Secular Woods`, `JASMINE`, `LEMON`, …);
  - some fabric spray / oil pages whose title matches a Medusa product name but is a **different product form or size** — e.g. site `CRYSTAL`, `FLORA`, `GOLD`, `OUDI` are *aerosol sprays* while Medusa only holds `*-mini-fabric-spray-100-ml` and `*-portable-aroma-oil-10ml-car-diffuser-oil` for those names; site `BROWN SUGAR` / `GOLD` / `BEAUTY` aroma oils are 170/500 ml bottles while Medusa holds the 10 ml car oil. Name-containment matching was evaluated and deliberately **not** added: it would attach the wrong SKU to those chunks. Left strict so every `product_handle` on a chunk is a true match.
- **Medusa products NOT on the site: 6** — `automatic-plug-in-aroma-diffuser`, `standalone-big-diffuser-bundle-free-2-aroma-oils`, `wall-mounted-lift-diffuser-elevator-scent-system`, plus Medusa demo drafts `shorts`, `t-shirt` and the test product `phase-2-verification-product-2026-12-26t1237`.
- **PDF pages matched to a Medusa product: 1 of 74** (the catalogue is mostly machines/ranges that are not in Medusa; 73 pages listed as unmatched by printed page number). Product knowledge therefore answers from the PDF/site chunks while price/stock/variants continue to come from Medusa tools — the intended split.

---

## 5. Conflicts journaled & delivery policy correction

### 5.1 Policy correction (was wrong from seed)

Source priority: **Medusa live data > approved policy config > catalog PDF > website copy**. The seeded delivery values were wrong; the UAE region (`metadata.delivery` / `metadata.policy` in Medusa, via `scripts/seed_delivery_policy.mjs`) now holds the owner-approved values:

```json
delivery: { "free_over": 100, "in_city": ["Dubai","Abu Dhabi","Sharjah","Ajman"],
            "in_city_eta_hours": 48, "remote_eta_min_hours": 48, "remote_eta_max_hours": 72,
            "eta_min_days": 2, "eta_max_days": 3, "cod": true, "cod_fee": 0 }
policy:   { "warranty_months": 12, "source": "owner-approved 2026-12-28" }
```

Live answers (Q8/Q15) now state: **AED 25 delivery, free over AED 100; 48h in-city; 48–72h remote; 1-year warranty; cash on delivery** — read from Medusa at request time.

### 5.2 Conflicts journaled during ingest

| Field | Approved policy | Website copy | Source | Resolution |
|---|---|---|---|---|
| `in_city_hours` | **48** | 24 ("in 24 hrs (Within city") | `https://dr-scent.com/delivery-policy/` | approved policy config wins; website page still advertises 24h (owner copy fix pending) |

(No other numeric conflict between policy config and site/PDF copy was detected: the banner's "free delivery above AED 100 / 48 hours inside the city" agrees with policy; the "free delivery across the GCC over AED 250" string is stripped as boilerplate/promo copy.)

---

## 6. Retrieval + planner (how answers are grounded)

- **Tool**: `knowledge_search(query, locale, product_handle?)` — `apps/api/src/modules/knowledge/knowledge.service.ts` implements `KnowledgeTools` from `@drscent/ai`; `packages/ai` stays Prisma/HTTP-free.
- **Planner** (`packages/ai/src/agent/plan.ts`): spec/knowledge questions (coverage, capacity, how-to, warranty, maintenance, ingredients, comparison) route to `knowledge_search`; combined price+spec questions run **both** `knowledge_search` and the Medusa catalogue search (`knowledgeQuery` alongside action `product`); price/stock/variants/promotions/orders never come from chunks.
- **Hybrid retrieval**: dense cosine (top-20 candidates) + BM25 over the tenant's chunk payload, fused with reciprocal-rank fusion, **top-k 5**, similarity floor **0.70**. Below the floor → `empty: true` → the agent asks/clarifies, never invents.
- **Unknown-entity gate**: if the question names an entity token absent from the tenant corpus, retrieval returns no facts (blocks fabricated models/fragrances) while comparison questions over known models still work.
- **Arabic**: AR chunks searched first; if below the floor, the query is widened with deterministic AR→EN hints and the shared product-noun mapping and EN chunks are used (`fallbackToEnglish: true`), reply still in Arabic. In this 20-question run every Arabic question was answered from **AR chunks** (`localeUsed=ar`, no fallback needed).
- **Journal**: every `agent.decision` AuditLog row carries `knowledge.citations[]` = `{id (chunk id), source, url|printedPage, kind, locale, title, score, vectorScore, keywordScore, productHandle}`, plus `factCount`, `factsKind`, `topK`, `query`, `localeUsed`, `fallbackToEnglish`. Example (Q20):

```json
"knowledge": { "topK": 5, "query": "كيف أستخدم جهاز التعطير المحمول؟", "locale": "ar",
  "citations": [ { "id": "4c4c4353-6810-5a21-9e4f-48028fb1c723", "source": "website",
    "url": "https://dr-scent.com/ar/حلول-عطرية/", "kind": "page", "locale": "ar",
    "score": 0.918, "vectorScore": 0.7707, "keywordScore": 0.5324 } ] }
```

---

## 7. 20-question knowledge proof (live API, final corpus)

Script: `scripts/verify_phase16_knowledge.py` → `make verify-phase16` (each question uses a fresh web session; verdict reads the decision journal from Postgres, not just the reply text).
Raw results: `/tmp/p16-knowledge.json`.

`passed=20/20 · with_citations=16/20 (2 policy rows answer from config by design, 2 traps have 0 by design) · traps_clean=2/2 · failures=0`

| # | Loc | Question | Expect | Citations | factsKind | Cards | Locale used | Chunk sources | Verdict |
|---|---|---|---|---|---|---|---|---|---|
| 1 | en | What is the warranty on the diffuser machines? | knowledge | 3 | products | 5 | en | website | PASS |
| 2 | en | How many square meters does the DR BIG diffuser cover? | knowledge | 5 | products | 5 | en | catalog_pdf, website | PASS |
| 3 | en | What are the scent notes in the Orchid fabric spray? | knowledge | 5 | products | 5 | en | catalog_pdf, website | PASS |
| 4 | en | What is the bottle capacity of the DR MINI? | knowledge | 5 | knowledge | 0 | en | catalog_pdf, website | PASS |
| 5 | en | What are the dimensions of the AC VOLTALIA diffuser? | knowledge | 3 | products | 5 | en | catalog_pdf, website | PASS |
| 6 | en | What sizes do Dr. Scent aroma oils come in? | knowledge | 5 | products | 5 | en | catalog_pdf, website | PASS |
| 7 | en | What is the difference between the DR BIG and the DR MINI? | knowledge | 5 | knowledge | 0 | en | catalog_pdf, website | PASS |
| 8 | en | How long does delivery take to Dubai? | policy | — (policy config) | policy | 0 | — | Medusa policy config | PASS |
| 9 | ar | كم مدة الضمان على أجهزة التعطير؟ | knowledge | 5 | knowledge | 0 | ar | website | PASS |
| 10 | ar | كم متر مربع يغطي جهاز DR BIG؟ | knowledge | 1 | knowledge | 0 | ar | catalog_pdf | PASS |
| 11 | ar | وش مكونات بخاخ عودي؟ | knowledge | 3 | products | 5 | ar | catalog_pdf, website | PASS |
| 12 | ar | كم سعة قارورة جهاز DR MINI؟ | knowledge | 5 | products | 5 | ar | catalog_pdf, website | PASS |
| 13 | ar | وش الفرق بين DR BIG و DR MINI؟ | knowledge | 5 | knowledge | 0 | ar | catalog_pdf, website | PASS |
| 14 | ar | وش أحجام زيوت دكتور سنت؟ | knowledge | 5 | products | 5 | ar | website | PASS |
| 15 | ar | كم مدة التوصيل لدبي؟ | policy | — (policy config) | policy | 0 | — | Medusa policy config | PASS |
| 16 | en | What is the coverage of the Dr. Scent Orbital Zero diffuser? | **trap** | 0 | products | 5 | en | — | PASS |
| 17 | ar | هل عندكم عطر اسمه زيفير؟ | **trap** | 0 | products | 0 | — | — | PASS |
| 18 | en | How do I refill the aroma oil bottle? | knowledge | 5 | products | 5 | en | website | PASS |
| 19 | en | What material is the LED dispenser made of? | knowledge | 5 | knowledge | 0 | en | catalog_pdf, website | PASS |
| 20 | ar | كيف أستخدم جهاز التعطير المحمول؟ | knowledge | 5 | knowledge | 0 | ar | website | PASS |

### Selected answer evidence

- **Q2 / Q10 (coverage):** "DR BIG diffuser covers 800 square metres, or 2400 cubic metres" / "جهاز دي آر بيغ يغطي مساحة 800 متر مربع، أي ما يعادل 2400 متر مكعب" — from PDF p.5 + site product page.
- **Q1 / Q9 (warranty):** "one-year warranty from the date of purchase, covering manufacturing defects…" — site warranty page chunks.
- **Q8 (delivery, policy):** "Delivery to United Arab Emirates is AED 25.00, free over AED 100.00. Inside the city (Dubai, Abu Dhabi, Sharjah, Ajman) it arrives within 48 hours. Remote areas take 48–72 hours. Devices carry a 1-year warranty. Cash on delivery…" — factsKind `policy`, from Medusa config.
- **Q16 (trap):** citations 0, reply: "I don't have the coverage details for the Orbital Zero diffuser confirmed on my side, so I don't want to guess. Could you confirm the exact model name…" — no invented specification, offers handoff/help.
- **Q17 (trap, AR):** citations 0, reply asks which category the visitor wants instead of confirming a non-existent fragrance.
- **Q7 / Q13 (comparison):** both models compared from cited chunks (800 m² / 2400 m³ / 1000 ml vs 30–100 m² / 100 ml / 150×150×62 mm, 593 g).
- Price/stock for cards in Q1–Q3, Q5, Q6, Q11, Q12, Q14, Q18 came from Medusa tools (cards > 0), never from chunks.

---

## 8. Verification runs

| Run | Command | Result |
|---|---|---|
| Knowledge proof (final) | `make verify-phase16` | 20/20 PASS, traps 2/2 clean |
| Website channel | `make verify-phase12` | **35/35 checks passed** |
| Unit tests | `npm test` | **82/82 pass**, 0 fail |
| Ingestion (full) | `python3 scripts/ingest_knowledge.py --pdf data/catalog/drscent-catalog.pdf` | 436 indexed, 431 website docs + 74 PDF docs → 639 chunks (157 newly embedded on that run) |
| Ingestion (re-run) | same command | **embedded=0 · unchanged=639 · deleted=0** (idempotent) |
| API typecheck/build | `npm run typecheck --workspace @drscent/api` / `npm run build --workspace @drscent/api` | clean |

### Commits (separate, per acceptance)

- `3f8e4ae` feat(knowledge): Phase 16 ingestion pipeline - sitemap crawl + catalog PDF OCR into Qdrant
- `0deacc5` feat(ai): knowledge_search tool, planner routing and hybrid retrieval (Phase 16)
- `ded8346` fix(policy): owner-approved UAE delivery/warranty values; unapproved markets reported missing
- `ab2b071` fix(knowledge): crawl re-run survives journalled failures and extraction errors
- `b5dfa8b` fix(ai): knowledge retrieval - unknown-entity gate, Arabic aspect evidence, filler stopwords
- `0071cde` fix(api): supervised lifecycle (SSE shutdown, launchd-aware start/restart, idempotent start)
- docs: Phase 16 report + approved task brief (this commit)

---

## 9. Open owner decisions

1. **Other markets have no approved policy values.** Only UAE (`aed`) has delivery/warranty config; `sar`, `qar`, `kwd`, `bhd`, `omr` regions carry **null** and the agent reports them as missing instead of quoting numbers (per instructions). Owner needs to supply free-over threshold, in-city/remote ETA and warranty for KSA, Qatar, Kuwait, Bahrain, Oman.
2. **Delivery policy page still says "24 hours in-city"** while the owner-approved value (and the site banner) is **48h**. Conflict is journaled; the page copy should be corrected on the website.
3. **Returns policy** is not stored in Medusa or approved config anywhere — the agent answers "no returns policy configured" rather than inventing one. Needs owner text if returns are supported.
4. **Catalogue mismatch:** 238 site product pages have no Medusa product (diffuser machines, polymers, site-only ranges) and 6 Medusa products (3 real + 3 demo drafts) are not on the site. Price/stock questions about site-only products will not return cards until they exist in Medusa (or a decision to sync).
5. **The 3 Arabic aroma URLs redirect-loop on the site** — measured root cause: `…/aroma/%d8%a3%d9%88%d8%b4%d9%86-%d8%a8%d8%b1%d9%8a%d8%b2/` (lower-case percent-encoding) returns `301 Location: <itself>`; the upper-case sitemap URL 301s to it. Same for `زيت-الخريف-العطري-الخريفي-170-مل` and `زيت-عطري-شتوي-عطري-170-مل`. Crawler journals and skips them; server redirect rule needs fixing.
6. **Refresh schedule (proposed, not installed):** `make ingest` is manual today (full run ≈ 75 min: 436 URLs at robots `Crawl-delay: 10` + ~1 min chunk/embed; PDF OCR is cached and only re-runs when the PDF hash changes; re-runs without site changes do 3 sitemap requests ≈ 30 s and embed 0 chunks). Proposal: nightly at 03:00 Asia/Dubai via launchd/cron running `cd ~/DrScent_AI && make ingest >> /tmp/ingest-nightly.log 2>&1`, plus a weekly PDF check; alert only if `failed` grows or the run exits non-zero. Awaiting owner approval before a scheduler is installed.
7. **PDF OCR quality:** 75 of 80 pages are OCR (fast traineddata). A slower/high-accuracy tesseract pass or a text-native catalogue export would improve spec fidelity (dimensions/weights especially).

---

## 10. How to re-run

```bash
make ingest          # crawl (resumable) + PDF OCR (cached) + chunk + embed + report
make ingest-crawl    # website step only
make verify-phase16  # 20-question proof (writes /tmp/p16-knowledge.json)
make verify-phase12  # 35/35 website-channel checks
npm test             # 82 unit tests
```

Environment (see `.env.example`): `KNOWLEDGE_ENABLED=true`, `KNOWLEDGE_MIN_SCORE=0.70`, `KNOWLEDGE_TOP_K=5`, `KNOWLEDGE_COLLECTION_PREFIX=drscent_knowledge_`, `EMBEDDING_PROVIDER/MODEL/DIM` (defaults: Ollama-compatible `127.0.0.1:11434/v1`, `embeddinggemma-2:740m`, 768).
