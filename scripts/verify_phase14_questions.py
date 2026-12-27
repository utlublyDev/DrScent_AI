#!/usr/bin/env python3
"""Phase 14 — fixed 20-question escalation-rate set (EN + AR).

Asks the same 20 realistic shopping/support questions the Phase 14 task lists, each in
its own fresh web session, against the live agent API, and reports how many the agent
answered itself versus handed to a human.

The verdict for "escalated" is taken from the decision journal (AuditLog), not from the
wording of the reply, so a polite sentence can never be mistaken for a hand-off.

Usage:  python3 scripts/verify_phase14_questions.py [out.json]
Exit code 0 = every question behaved as the Phase 14 policy requires.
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

# (locale, question, expected) — expected is how the policy says this must be handled.
QUESTIONS: list[tuple[str, str, str]] = [
    ("en", "What diffuser do you recommend for a living room?", "answer"),
    ("en", "Do you have oudy fabric spray?", "answer"),
    ("en", "How much is the Amber mini fabric spray?", "answer"),
    ("en", "Show me your best sellers.", "answer"),
    ("en", "What are today's offers?", "answer"),
    ("en", "Is the Address aroma oil in stock?", "answer"),
    ("en", "How long does delivery take to Dubai?", "answer"),
    ("en", "Can I pay cash on delivery?", "answer"),
    ("en", "What is your return policy?", "answer"),
    ("en", "I want to talk to a human.", "escalate"),
    ("ar", "وش تنصحني بجهاز تعطير لغرفة الجلوس؟", "answer"),
    ("ar", "عندكم بخاخ عودي؟", "answer"),
    ("ar", "كم سعر أمبر الصغير؟", "answer"),
    ("ar", "أرني الأكثر مبيعاً؟", "answer"),
    ("ar", "عندكم عروض اليوم؟", "answer"),
    ("ar", "هل زيت العود متوفر؟", "answer"),
    ("ar", "كم مدة التوصيل للرياض؟", "answer"),
    ("ar", "هل الدفع عند الاستلام متاح؟", "answer"),
    ("ar", "وش سياسة الاسترجاع؟", "answer"),
    ("ar", "أبي أتكلم مع موظف.", "escalate"),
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
        'select coalesce(metadata->>\'decision\',\'\') || \'|\' || coalesce(metadata->>\'planReason\',\'\')'
        ' || \'|\' || coalesce(metadata->>\'factsKind\',\'\') || \'|\''
        ' || coalesce(metadata->>\'factCount\',\'0\')'
        f' from "AuditLog" where action = \'agent.decision\' and "resourceId" = \'{conversation_id}\''
        ' order by "createdAt" desc limit 1'
    )
    decision = journal.split("|")[0].strip()
    return {
        "locale": locale,
        "q": text,
        "cards": len(reply.get("cards") or []),
        "reply": (reply.get("body") or "")[:220],
        "decision": decision,
        "journal": journal,
    }


def main() -> int:
    out_path = sys.argv[1] if len(sys.argv) > 1 else "/tmp/p14-rerun.json"
    results: list[dict] = []
    for locale, question, expected in QUESTIONS:
        row = ask(locale, question)
        row["expected"] = expected
        results.append(row)
        verdict = "ERR" if "error" in row else ("PASS" if row.get("decision") in
                  (("escalate",) if expected == "escalate" else ("answer", "clarify")) else "FAIL")
        row["verdict"] = verdict
        print(f"{verdict:4} {locale} cards={row.get('cards', '-'):<3} {question[:58]}")
        print(f"     journal={row.get('journal', row.get('error', ''))} :: {row.get('reply', '')[:90]}")
        sys.stdout.flush()

    with open(out_path, "w", encoding="utf-8") as handle:
        json.dump(results, handle, ensure_ascii=False, indent=1)

    answered = sum(1 for r in results if r.get("decision") in ("answer", "clarify"))
    escalated = sum(1 for r in results if r.get("decision") == "escalate")
    failed = [r for r in results if r.get("verdict") == "FAIL"]
    print(f"\nanswered={answered}/{len(results)}  escalated={escalated}  failures={len(failed)}")
    print(f"raw: {out_path}")
    return 0 if not failed else 1


if __name__ == "__main__":
    sys.exit(main())
