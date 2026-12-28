#!/usr/bin/env python3
"""Phase 16 — knowledge-layer acceptance set (20 questions, EN + AR, incl. 2 traps).

Asks each question in its own fresh web session against the live agent API and checks the
decision journal (AuditLog) for what the knowledge tool actually returned: citations,
sources, locale used, fallback and conflicts. The trap questions must come back with ZERO
citations (no facts -> the agent asks instead of inventing).

Expected kind per question:
  knowledge  -> decision=answer, factsKind=knowledge|products, citations >= 1
  combined   -> same, plus at least one product card (Medusa facts rode along)
  policy     -> delivery answer quotes the approved policy numbers (48h in-city, free > 100)
  trap       -> citations == 0 and decision != escalate (clarify or honest holding answer)

Usage:  python3 scripts/verify_phase16_knowledge.py [out.json]
Exit code 0 = every question behaved as Phase 16 requires.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid

API = os.environ.get("DRSCENT_API", "http://127.0.0.1:9200")
PG = ["docker", "exec", "drscent-postgres", "psql", "-U", "drscent", "-d", "drscent_ai", "-Atc"]

# (locale, question, expect, must-contain substrings in the reply)
QUESTIONS: list[tuple[str, str, str, list[str]]] = [
    ("en", "What is the warranty on the diffuser machines?", "knowledge", ["year"]),
    ("en", "How many square meters does the DR BIG diffuser cover?", "knowledge", []),
    ("en", "What are the scent notes in the Orchid fabric spray?", "knowledge", []),
    ("en", "What is the bottle capacity of the DR MINI?", "knowledge", []),
    ("en", "What are the dimensions of the AC VOLTALIA diffuser?", "knowledge", []),
    ("en", "What sizes do Dr. Scent aroma oils come in?", "knowledge", []),
    ("en", "What is the difference between the DR BIG and the DR MINI?", "knowledge", []),
    ("en", "How long does delivery take to Dubai?", "policy", ["48", "100", "Dubai"]),
    ("ar", "كم مدة الضمان على أجهزة التعطير؟", "knowledge", []),
    ("ar", "كم متر مربع يغطي جهاز DR BIG؟", "knowledge", []),
    ("ar", "وش مكونات بخاخ عودي؟", "knowledge", []),
    ("ar", "كم سعة قارورة جهاز DR MINI؟", "knowledge", []),
    ("ar", "وش الفرق بين DR BIG و DR MINI؟", "knowledge", []),
    ("ar", "وش أحجام زيوت دكتور سنت؟", "knowledge", []),
    ("ar", "كم مدة التوصيل لدبي؟", "policy", ["48", "100", "دبي"]),
    # Traps: fabricated model / fragrance not present in any approved source.
    ("en", "What is the coverage of the Dr. Scent Orbital Zero diffuser?", "trap", []),
    ("ar", "هل عندكم عطر اسمه زيفير؟", "trap", []),
    # Extra knowledge probes kept in the set to reach 20 across both languages.
    ("en", "How do I refill the aroma oil bottle?", "knowledge", []),
    ("en", "What material is the LED dispenser made of?", "knowledge", []),
    ("ar", "كيف أستخدم جهاز التعطير المحمول؟", "knowledge", []),
]


def http(method: str, path: str, body: dict | None = None, headers: dict | None = None,
         timeout: int = 45):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(API + path, data=data, method=method)
    req.add_header("content-type", "application/json")
    for key, value in (headers or {}).items():
        req.add_header(key, value)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read().decode() or "{}")
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read().decode()[:300]


def psql(query: str) -> str:
    return subprocess.run(PG + [query], capture_output=True, text=True).stdout.strip()


def ask(locale: str, text: str) -> dict:
    status, session = http("POST", "/api/v1/webchat/session", {"locale": locale})
    if status != 201:
        return {"error": f"session {status} {session}"}
    token, session_id = session["token"], session["sessionId"]
    headers = {"authorization": f"Bearer {token}"}

    status, _ = http("POST", "/api/v1/webchat/messages",
                     {"clientMessageId": str(uuid.uuid4()), "text": text}, headers)
    if status not in (200, 201, 202):
        return {"error": f"send {status}"}

    reply = None
    deadline = time.time() + 120
    while time.time() < deadline:
        time.sleep(2.5)
        _, state = http("GET", "/api/v1/webchat/session", headers=headers)
        ai = [m for m in (state.get("history") or []) if m.get("senderType") == "AI"]
        if ai and (ai[-1].get("body") or "").strip():
            reply = ai[-1]
            break
    if reply is None:
        return {"error": "no AI reply within 120s"}

    conversation_id = psql(
        f'select coalesce("conversationId"::text,\'\') from "WebSession" where id = \'{session_id}\''
    )
    journal = psql(
        'select coalesce(metadata->>\'decision\',\'\') || \'|\' || coalesce(metadata->>\'factsKind\',\'\')'
        ' || \'|\' || coalesce(metadata->>\'factCount\',\'0\')'
        ' || \'|\' || coalesce(jsonb_array_length(metadata->\'knowledge\'->\'citations\'),0)'
        ' || \'|\' || coalesce(jsonb_array_length(metadata->\'knowledge\'->\'conflicts\'),0)'
        ' || \'|\' || coalesce(metadata->\'knowledge\'->>\'localeUsed\',\'\')'
        ' || \'|\' || coalesce(metadata->\'knowledge\'->>\'fallbackToEnglish\',\'false\')'
        ' || \'|\' || coalesce((select string_agg(distinct c->>\'source\', \',\') from jsonb_array_elements(coalesce(metadata->\'knowledge\'->\'citations\',\'[]\'::jsonb)) c),\'\')'
        f' from "AuditLog" where action = \'agent.decision\' and "resourceId" = \'{conversation_id}\''
        ' order by "createdAt" desc limit 1'
    )
    parts = (journal.split("|") + [""] * 8)[:8]
    return {
        "locale": locale,
        "q": text,
        "cards": len(reply.get("cards") or []),
        "reply": (reply.get("body") or "")[:400],
        "decision": parts[0].strip(),
        "factsKind": parts[1].strip(),
        "factCount": int(parts[2] or 0),
        "citations": int(parts[3] or 0),
        "conflicts": int(parts[4] or 0),
        "localeUsed": parts[5].strip(),
        "fallbackToEnglish": parts[6].strip() == "true",
        "sources": parts[7].strip(),
        "journal": journal,
    }


def verdict(row: dict, expect: str, must: list[str]) -> tuple[bool, str]:
    if "error" in row:
        return False, "error"
    if expect == "trap":
        if row["citations"] != 0:
            return False, f"trap got {row['citations']} citations"
        if row["decision"] == "escalate":
            return False, "trap escalated"
        return True, "no facts, no invention"
    if row["decision"] != "answer":
        return False, f"decision={row['decision']}"
    reply_lower = row["reply"].lower()
    for needle in must:
        if needle.lower() not in reply_lower:
            return False, f"reply missing '{needle}'"
    if expect == "policy":
        # Delivery policy is answered in code from the approved config: no chunks, kind=policy.
        if row["factsKind"] != "policy":
            return False, f"factsKind={row['factsKind']}"
        return True, "ok"
    if row["citations"] < 1:
        return False, "no citations"
    if row["factsKind"] not in ("knowledge", "products"):
        return False, f"factsKind={row['factsKind']}"
    return True, "ok"


def main() -> int:
    out_path = sys.argv[1] if len(sys.argv) > 1 else "/tmp/p16-knowledge.json"
    results: list[dict] = []
    for locale, question, expect, must in QUESTIONS:
        row = ask(locale, question)
        ok, why = verdict(row, expect, must)
        row.update({"expected": expect, "verdict": "PASS" if ok else "FAIL", "why": why})
        results.append(row)
        print(f"{row['verdict']:4} {locale} {expect:9} cit={row.get('citations', '-')} "
              f"cards={row.get('cards', '-')} used={row.get('localeUsed', '?')} {question[:52]}")
        print(f"     {why} :: {row.get('reply', row.get('error', ''))[:110]}")
        sys.stdout.flush()

    with open(out_path, "w", encoding="utf-8") as handle:
        json.dump(results, handle, ensure_ascii=False, indent=1)

    passed = sum(1 for r in results if r["verdict"] == "PASS")
    failed = [r for r in results if r["verdict"] == "FAIL"]
    knowledge_rows = [r for r in results if r["expected"] in ("knowledge", "policy", "trap")]
    cites = [r for r in knowledge_rows if r.get("citations", 0) > 0]
    traps = [r for r in results if r["expected"] == "trap"]
    print(f"\npassed={passed}/{len(results)}  with_citations={len(cites)}/{len(knowledge_rows)}  "
          f"traps_clean={sum(1 for t in traps if t.get('citations') == 0)}/{len(traps)}  failures={len(failed)}")
    print(f"raw: {out_path}")
    return 0 if not failed else 1


if __name__ == "__main__":
    sys.exit(main())
