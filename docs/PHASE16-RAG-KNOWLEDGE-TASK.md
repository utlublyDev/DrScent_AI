# Phase 16 — RAG knowledge layer (APPROVED by Hossam 2026-12-28)

Goal: agent answers product/policy knowledge questions from real
sources, not model memory. Sources: dr-scent.com, drscent-catalog.pdf
(provided 2026-12-28 at ~/DrScent_AI/data/catalog/drscent-catalog.pdf,
19.6 MB — ingest from there; do not commit the PDF to git, gitignore data/),
Medusa APIs (already live tools, unchanged). Qdrant already in stack.

## Source priority (hard rule, journal conflicts)
Medusa live data (price/stock/variants/promotions/orders/shipping)
> approved policy config (delivery/returns/warranty/COD)
> catalog PDF (specs) > website copy (descriptions/FAQ).
On conflict: use higher source, journal conflict with both values.
Immediate fix: seeded delivery values are WRONG vs live site
(free delivery above AED 100, 48h in-city Dubai/Abu Dhabi/Sharjah/
Ajman, 48-72h remote, 1-year warranty). Correct policy config per
market from site/owner values; do not invent other markets' values —
report missing ones.

## Ingestion pipeline (scripts/, idempotent, re-runnable)
1. Website: crawl dr-scent.com sitemap + product/category/policy/FAQ
   pages (EN + AR where present), respect robots, rate-limit,
   store raw snapshot + URL + fetched_at + content hash. Skip
   unchanged pages on re-run.
2. Catalog PDF: extract text + tables per product, keep page numbers
   as citation metadata; OCR only if text layer missing (report).
3. Chunking: by product/section, 300-600 tokens, overlap 50, metadata
   {source, url|page, product_handle?, locale, category, fetched_at,
   hash}. Product chunks link to Medusa handle/SKU when matchable;
   report unmatched products both ways (site-not-in-Medusa and
   Medusa-not-on-site).
4. Embeddings: existing provider-agnostic client; one Qdrant
   collection per tenant (tenant isolation mandatory), payload
   indexes on locale/category/product_handle/source.
5. Refresh: manual script now + documented schedule later; stale
   chunk removal by hash diff; ingestion report (pages, chunks,
   skipped, conflicts found).

## Retrieval in agent
- New typed tool knowledge_search(query, locale, product_handle?)
  in commerce/knowledge module; packages/ai stays Prisma/HTTP-free,
  tool injected like existing commerce tools.
- Planner: knowledge questions (coverage, capacity, how to use,
  warranty, maintenance, ingredients, comparison) route to
  knowledge_search BEFORE answer; product price/stock still Medusa.
  Combined questions merge both fact sets; model words only.
- Retrieval: hybrid (vector + keyword/BM25 if available), top-k 5,
  score threshold; below threshold = no facts -> clarifying question
  or holding reply, never invented specs.
- Answers cite facts internally in journal (chunk ids, source,
  score); customer-facing copy natural EN/AR, no raw URLs unless
  product page link helps.
- Arabic queries retrieve AR chunks first, fall back EN with
  translation in reply; product noun mapping reused.

## Acceptance
- 20-question knowledge set EN+AR in report: coverage/capacity/
  warranty/maintenance/comparison/policy questions answered from
  chunks with journalled citations; price/stock still from Medusa;
  2 trap questions (nonexistent product/spec) -> no invention.
- Delivery answer corrected: free over AED 100, 48h in-city (UAE).
- verify_phase12 35/35, 20-question set 18/20+, npm test green,
  ingestion re-run is idempotent (0 changed chunks second run).
- Separate commits: ingestion, retrieval tool+planner, policy fix.
- Report docs/PHASE16-REPORT.md: sources, chunk counts, unmatched
  products, conflicts journalled, open owner decisions.
Do not touch .env/secrets; new env vars in .env.example only.
