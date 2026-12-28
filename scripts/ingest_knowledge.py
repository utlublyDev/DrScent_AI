#!/usr/bin/env python3
"""Phase 16 — RAG knowledge ingestion (site + catalog PDF -> Qdrant).

Sources (priority is resolved in the agent, not here):
  1. Website dr-scent.com   — sitemap -> product / product_cat / policy / FAQ pages, EN + AR.
  2. Catalog PDF            — image-based (no text layer) -> OCR per page, tables as rows,
                              page numbers kept as citation metadata.

Idempotent by content hash: a re-run with unchanged sources embeds nothing, changes nothing
and deletes nothing (second run reports 0 changed chunks).

    python3 scripts/ingest_knowledge.py                 # full run (crawl cache -> pdf -> index)
    python3 scripts/ingest_knowledge.py --crawl-only    # only refresh website snapshots
    python3 scripts/ingest_knowledge.py --skip-crawl    # reuse snapshots, re-chunk/embed/diff
    python3 scripts/ingest_knowledge.py --no-embed      # dry run: chunk + report, no Qdrant writes

Do not edit .env here. New env vars have code defaults (see .env.example):
  EMBEDDING_BASE_URL, EMBEDDING_MODEL, EMBEDDING_API_KEY, EMBEDDING_DIM,
  QDRANT_URL, KNOWLEDGE_COLLECTION_PREFIX, KNOWLEDGE_PDF.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
import unicodedata
import urllib.parse
import urllib.robotparser
import uuid

import fitz  # PyMuPDF
import requests
import tiktoken
from bs4 import BeautifulSoup

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(ROOT, "data", "knowledge")
RAW_SITE = os.path.join(DATA_DIR, "raw", "site")
RAW_PDF = os.path.join(DATA_DIR, "raw", "pdf")
TESSDATA = os.path.join(DATA_DIR, "tessdata")
INDEX_FILE = os.path.join(RAW_SITE, "index.json")
PDF_CACHE = os.path.join(RAW_PDF, "pages.json")

SITE = "https://dr-scent.com"
USER_AGENT = "DrScentKnowledgeBot/1.0 (+https://dr-scent.com/robots.txt)"
DEFAULT_PDF = "/Users/hossam/Downloads/dr-scent-catalog-extracted/drscent-catalog.pdf"
DEFAULT_DELAY = 10.0  # robots.txt Crawl-delay: 10
SITEMAPS = ["page-sitemap.xml", "product_cat-sitemap.xml", "product-sitemap.xml"]

# Pages in the sitemap that are transactional shells, not knowledge.
SKIP_PAGE_RE = re.compile(
    r"/(cart|checkout[^/]*|wishlist|my-account|account|login|register|shop)/?$", re.I
)

BOILERPLATE = [
    re.compile(r"free delivery on orders? above aed\s*100\.?\s*delivery within 48 hours inside the city\s*-?\s*\(t&c apply\)\.?", re.I),
    re.compile(r"top quality products\.?\s*top-notch customer support\.?", re.I),
    re.compile(r"subscribe\s*&\s*save\s*15%\s*on refills\.?", re.I),
    re.compile(r"free delivery across the gcc on orders over aed\s*250\.?", re.I),
]


def load_env() -> dict:
    env: dict[str, str] = {}
    path = os.path.join(ROOT, ".env")
    if os.path.exists(path):
        for line in open(path, encoding="utf-8"):
            s = line.strip()
            if not s or s.startswith("#") or "=" not in s:
                continue
            k, v = s.split("=", 1)
            env[k.strip()] = v.strip().strip('"').strip("'").split("  #")[0].strip()
    for k, v in os.environ.items():
        env[k] = v
    return env


ENV = load_env()
QDRANT_URL = ENV.get("QDRANT_URL", "http://127.0.0.1:6335").rstrip("/")
MEDUSA_BASE = ENV.get("MEDUSA_BASE_URL", "http://127.0.0.1:9100").rstrip("/")
MEDUSA_KEY = ENV.get("MEDUSA_SECRET_KEY", "")
EMBED_BASE = ENV.get("EMBEDDING_BASE_URL", "http://127.0.0.1:11434/v1").rstrip("/")
EMBED_MODEL = ENV.get("EMBEDDING_MODEL", "embeddinggemma-2:740m")
EMBED_KEY = ENV.get("EMBEDDING_API_KEY") or ""
EMBED_DIM = int(ENV.get("EMBEDDING_DIM", "768"))
COLLECTION_PREFIX = ENV.get("KNOWLEDGE_COLLECTION_PREFIX", "drscent_knowledge_")
TENANT_SLUG = ENV.get("WAHA_DEFAULT_TENANT_SLUG", "dr-scent-dev")

TOKENIZER = tiktoken.get_encoding("cl100k_base")


# --------------------------------------------------------------------------- helpers
def sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def norm_ws(text: str) -> str:
    text = unicodedata.normalize("NFC", text)
    text = text.replace("\u200f", "").replace("\u200e", "").replace("\u202a", "").replace("\u202c", "")
    return re.sub(r"[ \t\u00a0]+", " ", text).strip()


def norm_key(text: str) -> str:
    """Lowercase alphanumeric key for product matching (ar/en tolerant)."""
    t = unicodedata.normalize("NFKD", text.lower())
    t = re.sub(r"[\u064b-\u0652\u0640]", "", t)
    t = re.sub(r"[^a-z0-9\u0600-\u06ff]+", " ", t)
    return re.sub(r"\s+", " ", t).strip()


def locale_of(url: str) -> str:
    path = urllib.parse.urlparse(url).path
    return "ar" if path.startswith("/ar/") or "/ar/" in path else "en"


def site_kind(url: str) -> str:
    path = urllib.parse.urlparse(url).path
    if "/shop/" in path:
        return "product"
    if "/product-category/" in path or "/ar/product-category/" in path:
        return "category"
    if re.search(r"(delivery|payment|refund|return|policy|terms|faq|privacy|cancel)", path, re.I):
        return "policy"
    return "page"


def atomic_write(path: str, data) -> None:
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def strip_boilerplate(text: str) -> str:
    for rx in BOILERPLATE:
        text = rx.sub(" ", text)
    return text


# --------------------------------------------------------------------------- robots + crawl
class PoliteCrawler:
    def __init__(self, delay: float | None):
        self.robots = urllib.robotparser.RobotFileParser()
        self.robots.set_url(f"{SITE}/robots.txt")
        self.delay = delay
        self.session = requests.Session()
        self.session.headers.update({"user-agent": USER_AGENT, "accept-language": "en,ar;q=0.9"})
        self.last_request = 0.0
        try:
            # urllib's RobotFileParser.read() sends a default UA and got an empty body on
            # this WPE host; fetch with the bot UA and parse the body directly.
            res = self.session.get(f"{SITE}/robots.txt", timeout=30)
            res.raise_for_status()
            self.robots.parse(res.text.splitlines())
        except Exception as err:  # fail closed on the delay, keep going on the file
            print(f"[warn] robots.txt unreadable: {err}")
        if self.delay is None:
            rd = self.robots.crawl_delay("*") or self.robots.crawl_delay(USER_AGENT)
            self.delay = float(rd) if rd else DEFAULT_DELAY
        print(f"[crawl] respecting robots.txt: delay={self.delay}s, can_fetch robots.txt=", end="")
        print(self.robots.can_fetch(USER_AGENT, f"{SITE}/"))

    def allowed(self, url: str) -> bool:
        return self.robots.can_fetch(USER_AGENT, url)

    def get(self, url: str, timeout: int = 45) -> requests.Response | None:
        if not self.allowed(url):
            return None
        wait = self.delay - (time.time() - self.last_request)
        if wait > 0:
            time.sleep(wait)
        try:
            res = self.session.get(url, timeout=timeout)
        finally:
            self.last_request = time.time()
        return res


def sitemap_entries(crawler: PoliteCrawler) -> list[dict]:
    """All page/product/category URLs with their sitemap lastmod. Blog posts are skipped."""
    out: dict[str, dict] = {}
    for name in SITEMAPS:
        url = f"{SITE}/{name}"
        res = crawler.get(url)
        if not res or res.status_code != 200:
            print(f"[warn] sitemap {name}: {res.status_code if res else 'blocked'}")
            continue
        res.encoding = "utf-8"
        for loc, mod in re.findall(
            r"<url>\s*<loc><!\[CDATA\[(.*?)\]\]></loc>\s*(?:<lastmod><!\[CDATA\[(.*?)\]\]></lastmod>)?",
            res.text,
            re.S,
        ):
            out.setdefault(loc, {"url": loc, "lastmod": mod or ""})
    # product_cat sitemap uses post-sitemap schema without <url> wrapper on some hosts
    for name in SITEMAPS[1:]:
        url = f"{SITE}/{name}"
        res = crawler.get(url)
        if res and res.status_code == 200:
            res.encoding = "utf-8"
            for loc in re.findall(r"<loc><!\[CDATA\[(.*?)\]\]></loc>", res.text):
                out.setdefault(loc, {"url": loc, "lastmod": ""})
    urls = []
    for entry in out.values():
        u = entry["url"]
        if SKIP_PAGE_RE.search(urllib.parse.urlparse(u).path):
            continue
        if "/wp-content/" in u or "/feed" in u:
            continue
        urls.append(entry)
    # policy/FAQ/category pages first, then products: a partial crawl still has the rules.
    order = {"policy": 0, "category": 1, "page": 2, "product": 3}
    urls.sort(key=lambda e: (order.get(site_kind(e["url"]), 9), e["url"]))
    return urls


def extract_html(html: str, url: str) -> dict:
    soup = BeautifulSoup(html, "lxml")
    meta: dict = {"alt_en_url": None, "category": None, "h1": None}
    for link in soup.find_all("link", rel=lambda v: v and "alternate" in v):
        if (link.get("hreflang") or "").startswith("en") and link.get("href"):
            meta["alt_en_url"] = link["href"]
    h1 = soup.find("h1")
    if h1:
        meta["h1"] = norm_ws(h1.get_text(" ", strip=True))
    crumbs = soup.select(".rank-math-breadcrumb a, .woocommerce-breadcrumb a, nav.breadcrumb a")
    if crumbs:
        parts = [norm_ws(a.get_text(" ", strip=True)) for a in crumbs]
        parts = [p for p in parts if p and p.lower() not in ("home", "الرئيسية")]
        meta["category"] = " / ".join(parts[:-1]) if len(parts) > 1 else (parts[0] if parts else None)

    for tag in soup(["script", "style", "noscript", "svg", "iframe", "form", "button", "select", "input"]):
        tag.decompose()
    for tag in soup.select("header, footer, nav, .elementor-location-header, .elementor-location-footer, .site-header, .site-footer, .elementor-popup-modal"):
        tag.decompose()
    root = soup.select_one("main") or soup.select_one("article") or soup.select_one(".entry-content") or soup.body
    if root is None:
        return {"title": meta.get("h1") or "", "text": "", "meta": meta}

    lines: list[str] = []
    title_suffix = norm_ws(soup.title.get_text(strip=True)) if soup.title else ""

    def add_block(text: str) -> None:
        text = norm_ws(text)
        if text:
            lines.append(text)

    for el in root.descendants:
        if getattr(el, "name", None) in ("h1", "h2", "h3", "h4"):
            txt = norm_ws(el.get_text(" ", strip=True))
            if txt:
                lines.append(f"## {txt}")
        elif getattr(el, "name", None) == "li":
            txt = norm_ws(el.get_text(" ", strip=True))
            if txt:
                lines.append(f"- {txt}")
        elif getattr(el, "name", None) == "tr":
            cells = [norm_ws(c.get_text(" ", strip=True)) for c in el.find_all(["td", "th"])]
            cells = [c for c in cells if c]
            if cells:
                lines.append(" | ".join(cells))
        elif getattr(el, "name", None) in ("p", "div") and not el.find(["p", "div", "li", "tr", "h1", "h2", "h3", "h4", "table"]):
            add_block(el.get_text(" ", strip=True))

    # dedupe consecutive identical lines (nested wrapper blocks repeat text)
    cleaned: list[str] = []
    for line in lines:
        if not cleaned or cleaned[-1] != line:
            cleaned.append(line)
    text = "\n".join(cleaned)
    text = strip_boilerplate(text)
    text = re.sub(r"\n{3,}", "\n\n", text).strip()

    title = meta.get("h1") or ""
    if not title:
        title = re.sub(r"\s*[–|-]\s*Dr\.?\s*Scent.*$", "", title_suffix).strip()
    meta["page_title"] = title_suffix
    return {"title": title, "text": text, "meta": meta}


def crawl_site(crawler: PoliteCrawler, limit: int | None = None) -> dict:
    os.makedirs(RAW_SITE, exist_ok=True)
    os.makedirs(os.path.join(RAW_SITE, "html"), exist_ok=True)
    index = {}
    if os.path.exists(INDEX_FILE):
        index = json.load(open(INDEX_FILE, encoding="utf-8"))
    entries = [e for e in sitemap_entries(crawler) if crawler.allowed(e["url"])]
    print(f"[crawl] sitemap pages/products/categories: {len(entries)} (blog sitemap excluded)")
    stats = {"total": len(entries), "skipped_unchanged": 0, "fetched": 0, "changed": 0, "failed": 0, "limit": limit}
    if limit:
        entries = entries[:limit]
    for i, entry in enumerate(entries, 1):
        url = entry["url"]
        lastmod = entry["lastmod"]
        prev = index.get(url)
        # A URL that failed on the same lastmod (redirect loop, 403, 5xx) is not retried every
        # run: the failure is recorded once and reported (the record has no "file"). Check it
        # BEFORE the unchanged check, which needs a snapshot file. A changed lastmod retries it.
        if prev and prev.get("error") and lastmod and prev.get("lastmod") == lastmod:
            stats["failed"] += 1
            continue
        if (
            prev
            and prev.get("file")
            and lastmod
            and prev.get("lastmod") == lastmod
            and os.path.exists(os.path.join(RAW_SITE, prev["file"]))
        ):
            stats["skipped_unchanged"] += 1
            continue
        try:
            res = crawler.get(url)
        except Exception as err:  # redirect loops, timeouts, connection resets - never abort the run
            stats["failed"] += 1
            index[url] = {
                "url": url,
                "locale": locale_of(url),
                "kind": site_kind(url),
                "lastmod": lastmod,
                "fetched_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "error": f"{type(err).__name__}: {str(err)[:160]}",
            }
            atomic_write(INDEX_FILE, index)
            print(f"[crawl {i}/{len(entries)}] FAIL {type(err).__name__} {url}")
            continue
        if res is None or res.status_code != 200:
            stats["failed"] += 1
            index[url] = {
                "url": url,
                "locale": locale_of(url),
                "kind": site_kind(url),
                "lastmod": lastmod,
                "fetched_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "error": f"status {getattr(res, 'status_code', 'blocked')}",
            }
            atomic_write(INDEX_FILE, index)
            print(f"[crawl {i}/{len(entries)}] FAIL {getattr(res, 'status_code', 'blocked')} {url}")
            continue
        res.encoding = res.encoding or "utf-8"
        try:
            extracted = extract_html(res.text, url)
            chash = sha256(extracted["title"] + "\n" + extracted["text"])
            file_id = hashlib.sha1(url.encode()).hexdigest()
            snap_file = f"html/{file_id}.json"
            # raw snapshot (gzipped html + extracted text + url + fetched_at + hash)
            with gzip.open(os.path.join(RAW_SITE, snap_file), "wt", encoding="utf-8") as fh:
                json.dump(
                    {
                        "url": url,
                        "locale": locale_of(url),
                        "kind": site_kind(url),
                        "lastmod": lastmod,
                        "fetched_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                        "content_hash": chash,
                        "title": extracted["title"],
                        "meta": extracted["meta"],
                        "text": extracted["text"],
                        "html": res.text,
                    },
                    fh,
                    ensure_ascii=False,
                )
        except Exception as err:  # one unparseable page must not abort a 400-page crawl
            stats["failed"] += 1
            index[url] = {
                "url": url,
                "locale": locale_of(url),
                "kind": site_kind(url),
                "lastmod": lastmod,
                "fetched_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "error": f"extract {type(err).__name__}: {str(err)[:160]}",
            }
            atomic_write(INDEX_FILE, index)
            print(f"[crawl {i}/{len(entries)}] FAIL extract {type(err).__name__} {url}")
            continue
        if prev and prev.get("content_hash") == chash:
            stats["skipped_unchanged"] += 1
        else:
            stats["changed"] += 1
        stats["fetched"] += 1
        index[url] = {
            "url": url,
            "file": snap_file,
            "locale": locale_of(url),
            "kind": site_kind(url),
            "lastmod": lastmod,
            "fetched_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "content_hash": chash,
            "title": extracted["title"],
        }
        atomic_write(INDEX_FILE, index)
        if i % 10 == 0 or i == len(entries):
            print(
                f"[crawl {i}/{len(entries)}] fetched={stats['fetched']} unchanged={stats['skipped_unchanged']} "
                f"changed={stats['changed']} failed={stats['failed']}"
            )
    stats["indexed"] = len(index)
    atomic_write(os.path.join(DATA_DIR, "crawl-stats.json"), stats)
    return stats


def load_site_docs() -> list[dict]:
    if not os.path.exists(INDEX_FILE):
        return []
    index = json.load(open(INDEX_FILE, encoding="utf-8"))
    docs = []
    for url, rec in index.items():
        if rec.get("error") or not rec.get("file"):
            continue  # failed fetch (redirect loop / 403): journalled in crawl-stats, never chunked
        path = os.path.join(RAW_SITE, rec["file"])
        if not os.path.exists(path):
            continue
        with gzip.open(path, "rt", encoding="utf-8") as fh:
            snap = json.load(fh)
        if not snap.get("text"):
            continue
        docs.append(
            {
                "doc_key": f"site:{url}",
                "source": "website",
                "kind": rec.get("kind") or "page",
                "url": url,
                "locale": rec.get("locale") or locale_of(url),
                "title": snap.get("title") or "",
                "text": snap["text"],
                "meta": snap.get("meta") or {},
                "fetched_at": snap.get("fetched_at"),
                "doc_hash": snap.get("content_hash") or sha256(snap["text"]),
            }
        )
    return docs


# --------------------------------------------------------------------------- OCR (catalog PDF)
def ensure_tessdata() -> str:
    """Arabic + English traineddata. Downloads the fast Arabic model into data/knowledge/tessdata
    when the system install lacks it (tesseract --list-langs showed eng only)."""
    os.makedirs(TESSDATA, exist_ok=True)
    system_dirs = ["/opt/homebrew/share/tessdata", "/usr/local/share/tessdata", "/usr/share/tesseract-ocr/5/tessdata", "/usr/share/tesseract-ocr/4.00/tessdata"]
    wanted = {"eng.traineddata", "ara.traineddata", "osd.traineddata"}
    for name in wanted:
        dest = os.path.join(TESSDATA, name)
        if os.path.exists(dest):
            continue
        for sd in system_dirs:
            src = os.path.join(sd, name)
            if os.path.exists(src):
                shutil.copy2(src, dest)
                break
        if not os.path.exists(dest) and name == "ara.traineddata":
            url = "https://github.com/tesseract-ocr/tessdata_fast/raw/main/ara.traineddata"
            print(f"[pdf] downloading {url} -> {dest}")
            r = requests.get(url, timeout=120)
            r.raise_for_status()
            open(dest, "wb").write(r.content)
    # tesseract looks for configs (tsv, hocr...) under <tessdata>/configs
    if not os.path.isdir(os.path.join(TESSDATA, "configs")):
        for sd in system_dirs:
            src = os.path.join(sd, "configs")
            if os.path.isdir(src):
                shutil.copytree(src, os.path.join(TESSDATA, "configs"))
                break
    if not os.path.exists(os.path.join(TESSDATA, "ara.traineddata")):
        raise RuntimeError("ara.traineddata missing: OCR of the Arabic catalog pages cannot run")
    return TESSDATA


def ocr_page_tsv(image_path: str, tessdata: str) -> list[dict]:
    """Tesseract OCR with word boxes; lines grouped into visual rows so tables stay readable."""
    folder = os.path.dirname(image_path)
    stem = os.path.splitext(os.path.basename(image_path))[0]
    # Leptonica on macOS can refuse absolute /tmp paths; run inside the folder with relative names.
    subprocess.run(
        ["tesseract", f"{stem}.png", stem, "-l", "ara+eng", "--tessdata-dir", tessdata, "--psm", "3", "tsv"],
        check=True,
        capture_output=True,
        cwd=folder,
    )
    rows = []
    tsv = open(os.path.join(folder, stem + ".tsv"), encoding="utf-8").read().splitlines()
    header = tsv[0].split("\t")
    idx = {k: i for i, k in enumerate(header)}
    lines: dict[tuple, dict] = {}
    for line in tsv[1:]:
        cells = line.split("\t")
        if len(cells) < 12:
            continue
        text = cells[idx["text"]].strip()
        if not text:
            continue
        try:
            conf = float(cells[idx["conf"]])
        except ValueError:
            continue
        if conf < 35:
            continue
        key = (cells[idx["block_num"]], cells[idx["par_num"]], cells[idx["line_num"]])
        l, t, w, h = (int(cells[idx[k]]) for k in ("left", "top", "width", "height"))
        rec = lines.setdefault(key, {"words": [], "x0": l, "y0": t, "x1": l + w, "y1": t + h})
        rec["words"].append((l, text))
        rec["x0"] = min(rec["x0"], l)
        rec["x1"] = max(rec["x1"], l + w)
        rec["y0"] = min(rec["y0"], t)
        rec["y1"] = max(rec["y1"], t + h)
    # cluster lines whose vertical centre is within half a line height (same table row)
    items = []
    for rec in lines.values():
        rec["text"] = " ".join(w for _, w in sorted(rec["words"]))
        rec["cy"] = (rec["y0"] + rec["y1"]) / 2
        rec["h"] = max(1, rec["y1"] - rec["y0"])
        items.append(rec)
    items.sort(key=lambda r: r["cy"])
    row_groups: list[list[dict]] = []
    for it in items:
        if row_groups and abs(it["cy"] - row_groups[-1][0]["cy"]) <= max(8, row_groups[-1][0]["h"] * 0.6):
            row_groups[-1].append(it)
        else:
            row_groups.append([it])
    out = []
    for group in row_groups:
        # RTL page: rightmost column first; LTR: leftmost first.
        arabic = sum(len(re.findall(r"[\u0600-\u06ff]", g["text"])) for g in group)
        latin = sum(len(re.findall(r"[A-Za-z]", g["text"])) for g in group)
        group = sorted(group, key=lambda g: g["x0"], reverse=arabic > latin)
        out.append({"text": " | ".join(g["text"] for g in group), "y": round(group[0]["cy"]), "x": group[0]["x0"]})
    return out


def detect_locale(text: str) -> str:
    ar = len(re.findall(r"[\u0600-\u06ff]", text))
    en = len(re.findall(r"[A-Za-z]", text))
    return "ar" if ar > en else "en"


OCR_NORMALIZER_VERSION = 3


def normalize_coverage_lines(text: str) -> str:
    """Deterministic repair for OCR'd coverage rows (see report: OCR limitation).

    The catalog lists coverage as an area/volume pair (m2, m3) with volume = area x 3 m.
    Tesseract reads the Arabic superscripts both as '2' and reverses the pair
    ('مناطق التغطية: 2م 2400, 2م 800'), which led the answer to quote 2400 m2.
    For a coverage row with exactly two numbers, the smaller number is the area (m2) and
    the larger one the volume (m3). Rows that already contain m2 and m3 are untouched.
    """
    out = []
    for line in text.split("\n"):
        compact = line.lower().replace(" ", "")
        # Arabic OCR sometimes returns the word reversed ("ةيطغتلا"), so match both forms.
        is_cov = "coverage" in compact or "التغطية" in line or "تغط" in line or "غتلا" in line
        if is_cov and not ("m2" in compact and "m3" in compact):
            nums = [int(n.replace(",", "")) for n in re.findall(r"\d[\d,]*", line)]
            nums = [n for n in nums if n >= 10]
            if len(nums) == 2:
                a, b = sorted(nums)
                if 1.5 <= (b / a) <= 5:
                    line = (
                        f"مناطق التغطية: {a} م2، {b} م3"
                        if ("التغطية" in line or "تغط" in line or "غتلا" in line)
                        else f"Coverage Areas: {a} m2, {b} m3"
                    )
        out.append(line)
    return "\n".join(out)


def ocr_pdf(pdf_path: str, force: bool = False) -> dict:
    """OCR every page. Cached by pdf sha256 so re-runs skip OCR unless the file changed."""
    os.makedirs(RAW_PDF, exist_ok=True)
    pdf_hash = sha256(open(pdf_path, "rb").read().hex())
    if not force and os.path.exists(PDF_CACHE):
        cached = json.load(open(PDF_CACHE, encoding="utf-8"))
        if cached.get("pdf_hash") == pdf_hash and cached.get("normalizer") == OCR_NORMALIZER_VERSION:
            print(f"[pdf] cached OCR pages: {len(cached['pages'])} (hash {pdf_hash[:12]})")
            return cached
    tessdata = ensure_tessdata()
    doc = fitz.open(pdf_path)
    text_layer_pages = 0
    pages = []
    tmpdir = os.path.join(RAW_PDF, "tmp")
    os.makedirs(tmpdir, exist_ok=True)
    for i, page in enumerate(doc, 1):
        native = page.get_text("text").strip()
        if len(native.split()) >= 3:
            text_layer_pages += 1
        pix = page.get_pixmap(dpi=150)
        png = os.path.join(tmpdir, f"page-{i:03d}.png")
        pix.save(png)
        rows = ocr_page_tsv(png, tessdata)
        body = "\n".join(r["text"] for r in rows)
        body = normalize_coverage_lines(norm_ws(body))
        # printed page number: a short line that is only a number / Arabic-Indic number
        printed = None
        for line in reversed(body.split("\n")):
            m = re.fullmatch(r"\s*([0-9\u0660-\u0669]{1,3})\s*", line)
            if m:
                printed = int(re.sub(r"[^\d]", "", "".join(str(ord(c) - 0x0660) if "\u0660" <= c <= "\u0669" else c for c in m.group(1))))
                break
        pages.append(
            {
                "page": i,
                "printed_page": printed,
                "locale": detect_locale(body),
                "text": body,
                "hash": sha256(body),
                "words": len(body.split()),
            }
        )
        if i % 10 == 0:
            print(f"[pdf] OCR {i}/80 pages")
        try:
            os.remove(png)
            os.remove(png[:-4] + ".tsv")
        except OSError:
            pass
    cache = {
        "pdf": pdf_path,
        "pdf_hash": pdf_hash,
        "pages_total": len(pages),
        "text_layer_pages": text_layer_pages,
        "ocr_pages": len(pages) - text_layer_pages,
        "pages": pages,
        "ocr_engine": "tesseract ara+eng (fast traineddata)",
        "normalizer": OCR_NORMALIZER_VERSION,
        "extracted_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    atomic_write(PDF_CACHE, cache)
    print(f"[pdf] OCR done: {len(pages)} pages ({text_layer_pages} with a text layer, rest OCR)")
    return cache


def load_pdf_docs() -> list[dict]:
    if not os.path.exists(PDF_CACHE):
        return []
    cache = json.load(open(PDF_CACHE, encoding="utf-8"))
    docs = []
    for pg in cache["pages"]:
        if not pg["text"] or pg["words"] < 5:
            continue
        docs.append(
            {
                "doc_key": f"pdf:{pg['page']}",
                "source": "catalog_pdf",
                "kind": "catalog",
                "url": None,
                "page": pg["page"],
                "printed_page": pg.get("printed_page"),
                "locale": pg["locale"],
                "title": f"Dr. Scent catalog page {pg['printed_page'] or pg['page']}",
                "text": pg["text"],
                "meta": {"ocr": True},
                "fetched_at": cache.get("extracted_at"),
                "doc_hash": pg["hash"],
            }
        )
    return docs


# --------------------------------------------------------------------------- chunking
def chunk_text(text: str, max_tokens: int = 550, min_tokens: int = 250, overlap: int = 50, target: int = 420) -> list[dict]:
    """300-600 token chunks, 50 overlap. Sections start at '## ' lines; short sections merge."""
    tokens = TOKENIZER.encode(text)
    if len(tokens) <= max_tokens:
        return [{"text": text, "tokens": len(tokens), "index": 0}] if text.strip() else []
    # split at section headings keeping the heading with its body
    parts = re.split(r"(?m)^(?=## )", text)
    sections = [p.strip() for p in parts if p.strip()]
    windows: list[dict] = []
    buf: list[str] = []
    buf_tokens = 0
    for sec in sections:
        stoks = len(TOKENIZER.encode(sec))
        if stoks > max_tokens:
            if buf:
                windows.append({"text": "\n".join(buf), "tokens": buf_tokens})
                buf, buf_tokens = [], 0
            st = TOKENIZER.encode(sec)
            step = max(1, max_tokens - overlap)
            for start in range(0, len(st), step):
                piece = st[start : start + max_tokens]
                if len(piece) < 60 and windows:
                    break
                windows.append({"text": TOKENIZER.decode(piece), "tokens": len(piece)})
                if start + max_tokens >= len(st):
                    break
        elif buf_tokens + stoks > max_tokens:
            windows.append({"text": "\n".join(buf), "tokens": buf_tokens})
            buf, buf_tokens = [sec], stoks
        else:
            buf.append(sec)
            buf_tokens += stoks
    if buf:
        if windows and buf_tokens < min_tokens and windows[-1]["tokens"] + buf_tokens <= max_tokens:
            windows[-1]["text"] += "\n" + "\n".join(buf)
            windows[-1]["tokens"] += buf_tokens
        else:
            windows.append({"text": "\n".join(buf), "tokens": buf_tokens})
    # final pass: guarantee max size + overlap between adjacent windows of the same doc
    out: list[dict] = []
    for i, w in enumerate(windows):
        if i == 0 or w["tokens"] >= min_tokens:
            out.append(w)
            continue
        if out and out[-1]["tokens"] + w["tokens"] <= max_tokens:
            out[-1]["text"] += "\n" + w["text"]
            out[-1]["tokens"] += w["tokens"]
        else:
            out.append(w)
    for i, w in enumerate(out):
        w["index"] = i
    return out


# --------------------------------------------------------------------------- embeddings + qdrant
def embed_texts(texts: list[str], batch: int = 16) -> list[list[float]]:
    headers = {"content-type": "application/json"}
    if EMBED_KEY:
        headers["authorization"] = f"Bearer {EMBED_KEY}"
    vectors: list[list[float]] = []
    for start in range(0, len(texts), batch):
        chunk = texts[start : start + batch]
        for attempt in range(3):
            try:
                res = requests.post(
                    f"{EMBED_BASE}/embeddings",
                    json={"model": EMBED_MODEL, "input": chunk},
                    headers=headers,
                    timeout=120,
                )
                if res.status_code == 200:
                    data = res.json()["data"]
                    data.sort(key=lambda d: d.get("index", 0))
                    vectors.extend(d["embedding"] for d in data)
                    break
                raise RuntimeError(f"embeddings {res.status_code}: {res.text[:160]}")
            except Exception as err:
                if attempt == 2:
                    raise
                time.sleep(1.5 * (attempt + 1))
    return vectors


def qc():
    from qdrant_client import QdrantClient

    return QdrantClient(url=QDRANT_URL, timeout=60)


def tenant_id() -> str:
    pg_user = ENV.get("PG_USER", "drscent")
    pg_db = ENV.get("PG_DB", "drscent_ai")
    try:
        out = subprocess.run(
            ["docker", "exec", "drscent-postgres", "psql", "-U", pg_user, "-d", pg_db, "-Atc", f"select id from \"Tenant\" where slug = '{TENANT_SLUG}'"],
            capture_output=True,
            text=True,
            timeout=30,
        ).stdout.strip()
        if out:
            return out.splitlines()[0].strip()
    except Exception as err:
        print(f"[warn] tenant lookup failed ({err}); falling back to slug")
    return TENANT_SLUG


def collection_name(tid: str) -> str:
    safe = re.sub(r"[^a-zA-Z0-9_]", "_", tid)
    return f"{COLLECTION_PREFIX}{safe}"


def ensure_collection(client, name: str) -> None:
    from qdrant_client.models import Distance, PayloadSchemaType, VectorParams

    existing = [c.name for c in client.get_collections().collections]
    if name not in existing:
        client.create_collection(collection_name=name, vectors_config=VectorParams(size=EMBED_DIM, distance=Distance.COSINE))
        print(f"[qdrant] created collection {name} (dim {EMBED_DIM}, cosine)")
    for field in ("tenant_id", "locale", "source", "category", "product_handle", "kind", "doc_key"):
        try:
            client.create_payload_index(collection_name=name, field_name=field, field_schema=PayloadSchemaType.KEYWORD)
        except Exception:
            pass


def scroll_existing(client, name: str) -> dict[str, dict]:
    out: dict[str, dict] = {}
    offset = None
    while True:
        points, offset = client.scroll(collection_name=name, limit=512, offset=offset, with_payload=True, with_vectors=False)
        for p in points:
            out[str(p.id)] = p.payload or {}
        if offset is None:
            break
    return out


# --------------------------------------------------------------------------- product linking
def medusa_headers() -> dict:
    """Medusa v2 secret key: Basic <base64(key)> with no username/colon (matches commerce.service.ts)."""
    import base64

    return {"authorization": "Basic " + base64.b64encode(MEDUSA_KEY.encode()).decode()}


def medusa_products() -> list[dict]:
    if not MEDUSA_KEY:
        return []
    headers = medusa_headers()
    out: list[dict] = []
    skip = 0
    while True:
        res = requests.get(
            f"{MEDUSA_BASE}/admin/products",
            params={"limit": 100, "offset": skip, "fields": "id,handle,title,variants.sku,variants.title"},
            headers=headers,
            timeout=60,
        )
        if res.status_code != 200:
            print(f"[warn] medusa products {res.status_code}: {res.text[:120]}")
            break
        data = res.json()
        rows = data.get("products", [])
        out.extend(rows)
        if len(rows) < 100:
            break
        skip += 100
    return out


def link_products(site_docs: list[dict], pdf_docs: list[dict]) -> dict:
    products = medusa_products()
    by_handle = {}
    by_key = {}
    for p in products:
        h = (p.get("handle") or "").lower()
        if h:
            by_handle[h] = p
        k = norm_key(p.get("title") or "")
        if k:
            by_key.setdefault(k, p)
    report = {"medusa_products": len(products), "site_matched": 0, "site_unmatched": [], "medusa_not_on_site": [], "pdf_matched": 0, "pdf_unmatched_pages": []}
    site_handles = set()
    for doc in site_docs:
        if doc["kind"] != "product":
            continue
        parsed = urllib.parse.urlparse(doc["url"])
        seg = [s for s in parsed.path.split("/") if s]
        slug = seg[-1] if seg else ""
        handle = None
        p = by_handle.get(slug.lower())
        if p is None and doc.get("meta", {}).get("alt_en_url"):
            alt = urllib.parse.urlparse(doc["meta"]["alt_en_url"]).path
            alt_slug = [s for s in alt.split("/") if s][-1] if alt else ""
            p = by_handle.get(alt_slug.lower())
        if p is None and doc["locale"] == "en":
            p = by_key.get(norm_key(doc.get("title") or ""))
        if p is not None:
            doc["product_handle"] = p["handle"]
            sku = None
            for v in p.get("variants") or []:
                if v.get("sku"):
                    sku = v["sku"]
                    break
            doc["sku"] = sku
            report["site_matched"] += 1
            site_handles.add(p["handle"].lower())
        else:
            report["site_unmatched"].append({"url": doc["url"], "locale": doc["locale"], "title": doc.get("title")})
    report["site_unmatched"] = report["site_unmatched"][:200]
    report["medusa_not_on_site"] = sorted([p["handle"] for p in products if (p.get("handle") or "").lower() not in site_handles])
    # PDF pages: best effort - link when a Medusa product title appears in the OCR text
    title_index = sorted(
        [(norm_key(p.get("title") or ""), p) for p in products if len(norm_key(p.get("title") or "")) >= 12],
        key=lambda t: -len(t[0]),
    )
    for doc in pdf_docs:
        key = norm_key(doc["text"])
        hit = None
        for k, p in title_index:
            if k and k in key:
                hit = p
                break
        if hit:
            doc["product_handle"] = hit["handle"]
            report["pdf_matched"] += 1
        else:
            report["pdf_unmatched_pages"].append(doc.get("printed_page") or doc.get("page"))
    return report


# --------------------------------------------------------------------------- conflicts
def policy_claims(text: str, url: str | None = None, page: int | None = None) -> list[dict]:
    """Numeric claims the crawled copy makes about delivery / warranty."""
    out = []
    t = text
    for m in re.finditer(r"free delivery[^.]{0,40}?(?:above|over)\s*(?:aed|AED)?\s*([0-9]+)", t, re.I):
        out.append({"field": "free_over_aed", "value": int(m.group(1)), "evidence": m.group(0)[:90]})
    for m in re.finditer(r"within\s*([0-9]{1,3})\s*hours?\s*(?:inside the city|within city|in city)", t, re.I):
        out.append({"field": "in_city_hours", "value": int(m.group(1)), "evidence": m.group(0)[:90]})
    for m in re.finditer(r"(?:within|in)\s*([0-9]{1,3})\s*hrs?\s*\(?(?:within city|inside city)", t, re.I):
        out.append({"field": "in_city_hours", "value": int(m.group(1)), "evidence": m.group(0)[:90]})
    for m in re.finditer(r"remote areas?[^.]{0,40}?within\s*([0-9])\s*[-–]\s*([0-9])\s*days", t, re.I):
        out.append({"field": "remote_days", "value": [int(m.group(1)), int(m.group(2))], "evidence": m.group(0)[:90]})
    for m in re.finditer(r"([0-9]{1,2})\s*[- ]\s*year\s*warranty", t, re.I):
        out.append({"field": "warranty_years", "value": int(m.group(1)), "evidence": m.group(0)[:90]})
    for m in re.finditer(r"warranty[^.]{0,20}?([0-9]{1,2})\s*years?", t, re.I):
        out.append({"field": "warranty_years", "value": int(m.group(1)), "evidence": m.group(0)[:90]})
    return out


def medusa_policy_values() -> dict:
    """Approved policy config currently stored on the UAE region (metadata.delivery)."""
    if not MEDUSA_KEY:
        return {}
    headers = medusa_headers()
    res = requests.get(
        f"{MEDUSA_BASE}/admin/regions",
        params={"limit": 20, "fields": "id,name,currency_code,metadata"},
        headers=headers,
        timeout=60,
    )
    if res.status_code != 200:
        return {}
    out = {}
    for r in res.json().get("regions", []):
        cur = (r.get("currency_code") or "").lower()
        out[cur] = {"name": r.get("name"), "delivery": (r.get("metadata") or {}).get("delivery") or {}, "policy": (r.get("metadata") or {}).get("policy") or {}}
    return out


def detect_conflicts(site_docs: list[dict], pdf_docs: list[dict]) -> list[dict]:
    pol = medusa_policy_values()
    uae = pol.get("aed", {}).get("delivery", {})
    policy = pol.get("aed", {}).get("policy", {})
    config = {
        "free_over_aed": uae.get("free_over"),
        "in_city_hours": uae.get("in_city_eta_hours"),
        "remote_days": [round((uae.get("remote_eta_min_hours") or 0) / 24), round((uae.get("remote_eta_max_hours") or 0) / 24)] if uae.get("remote_eta_max_hours") else None,
        "warranty_years": policy.get("warranty_years"),
    }
    conflicts = []
    for doc in site_docs:
        if doc["locale"] != "en":
            continue
        for claim in policy_claims(doc["text"]):
            cv = config.get(claim["field"])
            if cv is None:
                continue
            if claim["value"] != cv:
                conflicts.append(
                    {
                        "field": claim["field"],
                        "policy_value": cv,
                        "copy_value": claim["value"],
                        "source": doc["url"],
                        "evidence": claim["evidence"],
                        "resolution": "approved policy config wins (delivery > website copy)",
                    }
                )
    # dedupe by (field, copy_value)
    seen = set()
    out = []
    for c in conflicts:
        k = (c["field"], json.dumps(c["copy_value"]))
        if k in seen:
            continue
        seen.add(k)
        out.append(c)
    return out


# --------------------------------------------------------------------------- main
def build_chunks(docs: list[dict], tid: str) -> list[dict]:
    points = []
    for doc in docs:
        windows = chunk_text(doc["text"])
        for w in windows:
            text = w["text"].strip()
            if len(text) < 40:
                continue
            chash = sha256(text)
            pid = str(uuid.uuid5(uuid.NAMESPACE_URL, f"{tid}|{doc['doc_key']}|{w['index']}"))
            payload = {
                "tenant_id": tid,
                "source": doc["source"],
                "kind": doc["kind"],
                "doc_key": doc["doc_key"],
                "title": doc.get("title") or "",
                "text": text,
                "locale": doc["locale"],
                "category": doc.get("category") or doc.get("meta", {}).get("category"),
                "product_handle": doc.get("product_handle"),
                "sku": doc.get("sku"),
                "url": doc.get("url"),
                "page": doc.get("page"),
                "printed_page": doc.get("printed_page"),
                "chunk_index": w["index"],
                "tokens": w["tokens"],
                "content_hash": chash,
                "doc_hash": doc["doc_hash"],
                "fetched_at": doc.get("fetched_at"),
            }
            points.append({"id": pid, "payload": payload, "text": text, "hash": chash})
    return points


def main() -> int:
    global TENANT_SLUG
    ap = argparse.ArgumentParser()
    ap.add_argument("--crawl-only", action="store_true")
    ap.add_argument("--skip-crawl", action="store_true")
    ap.add_argument("--no-embed", action="store_true")
    ap.add_argument("--pdf", default=ENV.get("KNOWLEDGE_PDF", DEFAULT_PDF))
    ap.add_argument("--delay", type=float, default=None)
    ap.add_argument("--limit", type=int, default=None)
    ap.add_argument("--force-ocr", action="store_true")
    ap.add_argument("--tenant", default=TENANT_SLUG)
    ap.add_argument("--report-out", default=os.path.join(DATA_DIR, "ingestion-report.json"))
    args = ap.parse_args()

    TENANT_SLUG = args.tenant
    os.makedirs(DATA_DIR, exist_ok=True)
    crawler = PoliteCrawler(args.delay)

    crawl_stats = None
    if args.crawl_only:
        crawl_stats = crawl_site(crawler, args.limit)
        print(json.dumps(crawl_stats, indent=2))
        return 0
    if not args.skip_crawl:
        crawl_stats = crawl_site(crawler, args.limit)

    site_docs = load_site_docs()
    print(f"[docs] website docs: {len(site_docs)}")
    if not os.path.exists(args.pdf):
        print(f"[error] catalog PDF not found: {args.pdf}")
        return 2
    pdf_cache = ocr_pdf(args.pdf, args.force_ocr)
    pdf_docs = load_pdf_docs()
    print(f"[docs] catalog PDF docs: {len(pdf_docs)} pages (OCR pages={pdf_cache.get('ocr_pages')}, text layer={pdf_cache.get('text_layer_pages')})")

    links = link_products(site_docs, pdf_docs)
    docs = site_docs + pdf_docs
    tid = tenant_id()
    chunks = build_chunks(docs, tid)
    print(f"[chunks] {len(chunks)} chunks from {len(docs)} docs (avg {sum(c['payload']['tokens'] for c in chunks) // max(1, len(chunks))} tokens)")
    conflicts = detect_conflicts(site_docs, pdf_docs)

    report = {
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "tenant": {"slug": args.tenant, "id": tid},
        "collection": collection_name(tid),
        "embedding": {"base_url": EMBED_BASE, "model": EMBED_MODEL, "dim": EMBED_DIM},
        "crawl": crawl_stats,
        "sources": {
            "website": {
                "pages": len(site_docs),
                "by_locale": {loc: sum(1 for d in site_docs if d["locale"] == loc) for loc in ("en", "ar")},
                "by_kind": {
                    k: sum(1 for d in site_docs if d["kind"] == k)
                    for k in sorted({d["kind"] for d in site_docs})
                },
            },
            "catalog_pdf": {
                "file": args.pdf,
                "pages_total": pdf_cache.get("pages_total"),
                "text_layer_pages": pdf_cache.get("text_layer_pages"),
                "ocr_pages": pdf_cache.get("ocr_pages"),
                "ocr_engine": pdf_cache.get("ocr_engine"),
                "chunks_pages": len(pdf_docs),
            },
        },
        "chunks": {
            "total": len(chunks),
            "embedded": 0,
            "unchanged": 0,
            "deleted": 0,
            "by_source": {s: sum(1 for c in chunks if c["payload"]["source"] == s) for s in ("website", "catalog_pdf")},
            "by_locale": {loc: sum(1 for c in chunks if c["payload"]["locale"] == loc) for loc in ("en", "ar")},
            "tokens": {"min": min((c["payload"]["tokens"] for c in chunks), default=0), "max": max((c["payload"]["tokens"] for c in chunks), default=0), "avg": round(sum(c["payload"]["tokens"] for c in chunks) / max(1, len(chunks)), 1)},
        },
        "products": {
            "medusa_products": links["medusa_products"],
            "site_matched": links["site_matched"],
            "site_not_in_medusa": links["site_unmatched"],
            "medusa_not_on_site": links["medusa_not_on_site"],
            "pdf_pages_matched_to_medusa": links["pdf_matched"],
            "pdf_pages_unmatched": links["pdf_unmatched_pages"][:80],
        },
        "conflicts": conflicts,
    }

    if args.no_embed:
        print("[dry-run] --no-embed: no Qdrant writes")
        atomic_write(args.report_out, report)
        print(json.dumps({"chunks": report["chunks"]["total"], "conflicts": len(conflicts)}, indent=2))
        return 0

    client = qc()
    name = collection_name(tid)
    ensure_collection(client, name)
    existing = scroll_existing(client, name)  # id -> payload

    # which docs changed vs the indexed state? (doc_hash comparison)
    indexed_doc_hash: dict[str, str] = {}
    for payload in existing.values():
        if payload.get("doc_key"):
            indexed_doc_hash[payload["doc_key"]] = payload.get("doc_hash")

    new_ids = {p["id"] for p in chunks}
    stale_ids = [pid for pid in existing if pid not in new_ids]
    # only embed chunks that are new or whose text hash changed
    to_embed = []
    unchanged = 0
    for p in chunks:
        old = existing.get(p["id"])
        if old and old.get("content_hash") == p["hash"] and old.get("doc_hash") == p["payload"]["doc_hash"]:
            unchanged += 1
        else:
            to_embed.append(p)
    vectors = embed_texts([p["text"] for p in to_embed]) if to_embed else []
    from qdrant_client.models import PointStruct

    batch = 128
    pts = [PointStruct(id=p["id"], vector=vec, payload=p["payload"]) for p, vec in zip(to_embed, vectors)]
    for start in range(0, len(pts), batch):
        client.upsert(collection_name=name, points=pts[start : start + batch])
    if stale_ids:
        for start in range(0, len(stale_ids), 256):
            client.delete(collection_name=name, points_selector=stale_ids[start : start + 256])

    report["chunks"].update({"embedded": len(to_embed), "unchanged": unchanged, "deleted": len(stale_ids), "total_after": len(chunks)})
    atomic_write(args.report_out, report)
    print(
        f"[index] {name}: total={len(chunks)} embedded={len(to_embed)} unchanged={unchanged} deleted={len(stale_ids)}"
    )
    print(f"[report] {args.report_out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
