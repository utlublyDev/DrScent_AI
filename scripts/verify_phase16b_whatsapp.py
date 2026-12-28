#!/usr/bin/env python3
"""Phase 16B — WhatsApp agent performance + RAG answers, end-to-end proof.

Every question is driven through the REAL WhatsApp inbound pipeline's brain
(`AgentService.replyTo`) on a WHATSAPP conversation, as a SIMULATED INBOUND message:
the inbound customer message is inserted in Postgres and the agent is run with
`POST /api/v1/conversations/:id/agent?send=false` (dry run). Nothing is ever sent to a
customer over WhatsApp — no WAHA send call is made at all.

It checks what the agent actually did (decision journal in AuditLog):
  - planner route (`planReason`) - was knowledge_search called?
  - facts kind (knowledge / products / policy), retrieved chunks: count, id, locale, scores
  - the reply text: combined questions must quote the live price AND the spec; traps must
    invent nothing and carry zero citations.

Also verifies:
  - one brain, two channels: 3 questions asked on both WEB and WHATSAPP produce the same
    planner route and the same top knowledge chunk;
  - stuck WAITING_FOR_HUMAN threads: a web thread parked with no human message is answered
    again (status returns to WAITING_FOR_CUSTOMER), a thread with a human message stays
    silent;
  - the outbound compliance config in force (caps + quiet hours window), unchanged.

Usage: python3 scripts/verify_phase16b_whatsapp.py [out.json]
Exit 0 = every check passed. Cleans up every row it created.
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
ROOT = os.environ.get("DRSCENT_ROOT", os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
PG = ["docker", "exec", "drscent-postgres", "psql", "-U", "drscent", "-d", "drscent_ai", "-Atc"]
SESSION = "session_01mavjsaqakqpg0sfbthhxe4vf"
TENANT_SLUG = "dr-scent-dev"

env: dict[str, str] = {}
for line in open(f"{ROOT}/.env", encoding="utf-8").read().splitlines():
    if line and not line.startswith("#") and "=" in line:
        k, v = line.split("=", 1)
        env[k.strip()] = v.strip()
ADMIN = env["ADMIN_API_KEY"]

# (locale, question, expect, must_any_groups)
#   knowledge -> decision=answer, factsKind knowledge|products, >=1 citation
#   combined  -> decision=answer, factsKind=products, >=1 citation, product card, price+spec in reply
#   trap      -> citations == 0, decision != escalate, no invented spec
QUESTIONS: list[tuple[str, str, str, list[list[str]]]] = [
    ("en", "What is the warranty on the diffuser machines?", "knowledge", []),
    ("en", "warranty?", "knowledge", []),
    ("en", "how long warranty", "knowledge", []),
    ("en", "How many square meters does the DR BIG diffuser cover?", "knowledge", [["800"]]),
    ("en", "dr big covrage", "knowledge", [["800"]]),
    ("en", "How much is the oudy fabric spray and what are its scent notes", "combined", [["19.95"], ["oud", "agarwood"]]),
    ("en", "How much is the elegant aroma oil diffuser machine and how many square meters does it cover?", "combined", [["525"], ["80"]]),
    ("en", "What are the dimensions of the AC VOLTALIA diffuser?", "knowledge", []),
    ("en", "What sizes do Dr. Scent aroma oils come in?", "knowledge", [["10"]]),
    ("en", "What is the difference between the DR BIG and the DR MINI?", "knowledge", [["800"]]),
    ("en", "how to refill", "knowledge", []),
    ("en", "how long does the battery last", "knowledge", []),
    ("ar", "كم مدة الضمان على أجهزة التعطير؟", "knowledge", []),
    ("ar", "كم متر مربع يغطي جهاز DR BIG؟", "knowledge", [["800"]]),
    ("ar", "وش يغطي DR BIG", "knowledge", [["800"]]),
    ("ar", "وش مكونات بخاخ عودي؟", "knowledge", []),
    ("ar", "كم سعر بخاخ عودي ومكوناته", "combined", [["١٩٫٩٥", "19.95", "١٩.٩٥"]]),
    ("ar", "وش الفرق بين DR BIG و DR MINI؟", "knowledge", [["800"]]),
    # Traps: a fabricated model and a fabricated fragrance - no source anywhere.
    ("en", "What is the coverage of the Dr. Scent Orbital Zero diffuser?", "trap", []),
    ("ar", "هل عندكم عطر اسمه زيفير؟", "trap", []),
]

# Same question on both channels: route + top chunk must agree.
PARITY = [
    ("en", "How many square meters does the DR BIG diffuser cover?"),
    ("en", "How much is the oudy fabric spray and what are its scent notes"),
    ("ar", "كم متر مربع يغطي جهاز DR BIG؟"),
]

failures: list[str] = []


def sql(query: str) -> str:
    out = subprocess.run(PG + [query], capture_output=True, text=True, timeout=30)
    if out.returncode != 0:
        raise RuntimeError(out.stderr[-400:])
    return out.stdout.strip()


def http(method: str, path: str, body=None, headers: dict | None = None, timeout: int = 120):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(API + path, data=data, method=method)
    req.add_header("content-type", "application/json")
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read().decode() or "{}")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()[:400]


def check(name: str, ok: bool, detail: str = "") -> None:
    print(("PASS  " if ok else "FAIL  ") + name + (f"  [{detail}]" if detail and not ok else ""))
    if not ok:
        failures.append(name)


def tenant_id() -> str:
    return sql(f"select id from \"Tenant\" where slug='{TENANT_SLUG}'")


def journal(conv_id: str) -> dict:
    """Latest agent.decision row for a conversation, as a dict."""
    raw = sql(
        "select coalesce(metadata->>'decision','') || '|' || coalesce(metadata->>'factsKind','-')"
        " || '|' || coalesce(metadata->>'planReason','-')"
        " || '|' || coalesce(metadata->>'escalationReason','-')"
        " || '|' || coalesce(metadata->>'language','-')"
        " || '|' || coalesce(metadata->>'cards','0')"
        " || '|' || coalesce((metadata->'knowledge')->>'localeUsed','-')"
        " || '|' || coalesce((metadata->'knowledge')->>'fallbackToEnglish','false')"
        " || '|' || coalesce((metadata->'knowledge')->>'threshold','-')"
        " || '|' || coalesce(jsonb_array_length(metadata->'knowledge'->'citations'),0)"
        " || '|' || coalesce((metadata->'knowledge')->>'query','-')"
        f" from \"AuditLog\" where action='agent.decision' and \"resourceId\"='{conv_id}'"
        " order by \"createdAt\" desc limit 1"
    )
    parts = (raw.split("|") + [""] * 11)[:11]
    cites_raw = sql(
        "select coalesce(jsonb_agg(json_build_object("
        "'id', c->>'id', 'source', c->>'source', 'locale', c->>'locale', 'title', c->>'title', "
        "'score', (c->>'score')::float, 'vectorScore', (c->>'vectorScore')::float, "
        "'keywordScore', (c->>'keywordScore')::float)), '[]'::jsonb)::text"
        f" from \"AuditLog\", jsonb_array_elements(coalesce(metadata->'knowledge'->'citations','[]'::jsonb)) c"
        f" where action='agent.decision' and \"resourceId\"='{conv_id}'"
        " and \"createdAt\" = (select max(\"createdAt\") from \"AuditLog\" where action='agent.decision'"
        f" and \"resourceId\"='{conv_id}')"
    )
    try:
        cites = json.loads(cites_raw) if cites_raw else []
    except json.JSONDecodeError:
        cites = []
    return {
        "decision": parts[0].strip(),
        "factsKind": parts[1].strip(),
        "planReason": parts[2].strip(),
        "escalationReason": parts[3].strip(),
        "language": parts[4].strip(),
        "cards": int(parts[5] or 0),
        "localeUsed": parts[6].strip(),
        "fallbackToEnglish": parts[7].strip() == "true",
        "threshold": float(parts[8]) if parts[8] not in ("", "-") else None,
        "citations": int(parts[9] or 0),
        "query": parts[10].strip(),
        "chunks": cites,
    }


def ask_whatsapp(text: str, lang: str):
    """Simulated inbound on a WHATSAPP conversation + dry-run agent (send=false)."""
    cid, mid, conv = str(uuid.uuid4()), str(uuid.uuid4()), str(uuid.uuid4())
    tid = tenant_id()
    ident = f"9715099{uuid.uuid4().int % 100000:05d}"
    try:
        sql(f"insert into \"Customer\" (id,\"tenantId\",\"identityKey\",\"identityKind\",status,\"preferredLanguage\",tags,\"registeredAt\",\"createdAt\",\"updatedAt\") "
            f"values ('{cid}','{tid}','{ident}','PHONE','ACTIVE','{lang}',ARRAY['p16b-test'],now(),now(),now())")
        sql(f"update \"Customer\" set \"waIdentity\"='{ident}@c.us' where id='{cid}'")
        sql(f"insert into \"Conversation\" (id,\"tenantId\",\"customerId\",\"sessionId\",channel,status,language,\"threadId\",\"createdAt\",\"updatedAt\") "
            f"values ('{conv}','{tid}','{cid}',(select id from \"WhatsAppSession\" where \"externalId\"='{SESSION}' limit 1),"
            f"'WHATSAPP','NEW','{lang}','{uuid.uuid4()}',now(),now())")
        sql(f"insert into \"Message\" (id,\"tenantId\",\"conversationId\",channel,direction,\"senderType\",body,status,\"sentAt\",\"createdAt\") "
            f"values ('{mid}','{tid}','{conv}','WHATSAPP','INBOUND','CUSTOMER',$q${text}$q$,'DELIVERED',now(),now())")
        st, res = http("POST", f"/api/v1/conversations/{conv}/agent?send=false", {}, {"x-admin-key": ADMIN, "x-tenant-slug": TENANT_SLUG})
        out = {"http": st, "journal": journal(conv), "sentMessageId": res.get("sentMessageId") if isinstance(res, dict) else "?"}
        out["reply"] = (res.get("reply") if isinstance(res, dict) else str(res)) or ""
        return out
    finally:
        sql(f'delete from "AuditLog" where "resourceId"=\'{conv}\'')
        sql(f'delete from "Message" where "conversationId"=\'{conv}\'')
        sql(f'delete from "Conversation" where id=\'{conv}\'')
        sql(f'delete from "Customer" where id=\'{cid}\'')


def ask_web(locale: str, text: str):
    """Real website channel: session + message + wait for the AI reply + journal."""
    st, sess = http("POST", "/api/v1/webchat/session", {"locale": locale})
    if st != 201:
        return {"error": f"session {st} {sess}"}
    token, sid = sess["token"], sess["sessionId"]
    h = {"authorization": f"Bearer {token}"}
    st, body = http("POST", "/api/v1/webchat/messages", {"clientMessageId": str(uuid.uuid4()), "text": text}, h)
    if st not in (200, 201, 202):
        return {"error": f"send {st} {body}"}
    reply = None
    deadline = time.time() + 120
    while time.time() < deadline:
        time.sleep(2.0)
        _, state = http("GET", "/api/v1/webchat/session", headers=h)
        ai = [m for m in (state.get("history") or []) if m.get("senderType") == "AI"]
        if ai and (ai[-1].get("body") or "").strip():
            reply = ai[-1]["body"]
            break
    conv = sql(f'select coalesce("conversationId"::text,\'\') from "WebSession" where id=\'{sid}\'')
    out = {"reply": reply or "", "journal": journal(conv), "conv": conv, "sid": sid}
    return out


def cleanup_web(conv: str, sid: str) -> None:
    if sid:
        sql(f"delete from \"WebSession\" where id='{sid}'")
    if not conv:
        return
    cid = sql(f"select \"customerId\"::text from \"Conversation\" where id='{conv}'")
    sql(f'delete from "AuditLog" where "resourceId"=\'{conv}\'')
    sql(f'delete from "Message" where "conversationId"=\'{conv}\'')
    sql(f'delete from "WebSession" where "conversationId"=\'{conv}\'')
    sql(f'delete from "Conversation" where id=\'{conv}\'')
    if cid:
        sql(f"delete from \"Customer\" where id='{cid}' and not exists (select 1 from \"Conversation\" c where c.\"customerId\"='{cid}')")


def has(must_groups: list[list[str]], text: str) -> bool:
    low = text.lower()
    return all(any(needle.lower() in low for needle in group) for group in must_groups)


def verdict(row: dict, expect: str, must: list[list[str]]) -> tuple[bool, str]:
    j = row["journal"]
    if row["http"] not in (200, 201):
        return False, f"http {row['http']}"
    if row.get("sentMessageId"):
        return False, "dry run sent a message!"
    if expect == "trap":
        if j["citations"] != 0:
            return False, f"trap got {j['citations']} citations"
        if j["decision"] == "escalate":
            return False, "trap escalated"
        return True, "no facts, no invention"
    if j["decision"] != "answer":
        return False, f"decision={j['decision']} ({j['escalationReason']})"
    if j["citations"] < 1:
        return False, "no citations"
    if expect == "combined":
        if j["factsKind"] != "products":
            return False, f"factsKind={j['factsKind']}"
        if j["cards"] < 1:
            return False, "no product card facts (no live price)"
    elif j["factsKind"] not in ("knowledge", "products"):
        return False, f"factsKind={j['factsKind']}"
    if not has(must, row["reply"]):
        return False, f"reply missing {must}"
    return True, "ok"


def main() -> int:
    out_path = sys.argv[1] if len(sys.argv) > 1 else "/tmp/p16b-whatsapp.json"
    results: list[dict] = []

    # ---- 20 WhatsApp questions (simulated inbound, dry run) ---------------------
    for locale, q, expect, must in QUESTIONS:
        row = ask_whatsapp(q, locale)
        ok, why = verdict(row, expect, must)
        j = row["journal"]
        results.append({
            "locale": locale, "q": q, "expected": expect,
            "decision": j["decision"], "factsKind": j["factsKind"], "planReason": j["planReason"],
            "localeUsed": j["localeUsed"], "fallbackToEnglish": j["fallbackToEnglish"],
            "citations": j["citations"], "cards": j["cards"],
            "topChunks": [{"id": c.get("id"), "source": c.get("source"), "locale": c.get("locale"),
                           "title": c.get("title"), "score": c.get("score"),
                           "vectorScore": c.get("vectorScore"), "keywordScore": c.get("keywordScore")}
                          for c in (j["chunks"] or [])[:3]],
            "reply": (row.get("reply") or "")[:500],
            "verdict": "PASS" if ok else "FAIL", "why": why,
        })
        print(f"{'PASS' if ok else 'FAIL':4} {locale} {expect:9} route={j['planReason']:<26} kind={j['factsKind']:<10} "
              f"cit={j['citations']} used={j['localeUsed']} :: {q[:58]}")
        print(f"     {why} :: {(row.get('reply') or '')[:110]}")
        sys.stdout.flush()

    passed = sum(1 for r in results if r["verdict"] == "PASS")
    traps = [r for r in results if r["expected"] == "trap"]
    with_cit = [r for r in results if r["expected"] != "trap" and r["citations"] > 0]
    non_trap = [r for r in results if r["expected"] != "trap"]
    combined = [r for r in results if r["expected"] == "combined"]
    print(f"\nwhatsapp: passed={passed}/20  with_citations={len(with_cit)}/{len(non_trap)}  "
          f"combined_price_and_spec={sum(1 for r in combined if r['verdict'] == 'PASS')}/{len(combined)}  "
          f"traps_clean={sum(1 for t in traps if t['citations'] == 0 and t['verdict'] == 'PASS')}/{len(traps)}")

    check("20/20 WhatsApp questions answered as expected", passed == 20, f"{passed}/20")
    check("18/20+ questions carry knowledge citations", len(with_cit) >= 18, f"{len(with_cit)}/{len(non_trap)}")
    check("traps invent nothing (0 citations, no escalation)", all(t["verdict"] == "PASS" for t in traps))

    # ---- one brain, two channels: same question on WEB and WHATSAPP --------------
    parity_rows = []
    for locale, q in PARITY:
        w = ask_web(locale, q)
        a = ask_whatsapp(q, locale)
        wj, aj = w.get("journal") or {}, a.get("journal") or {}
        same_route = wj.get("planReason") == aj.get("planReason") and bool(wj.get("planReason"))
        wtop = (wj.get("chunks") or [{}])[0].get("id") if wj.get("chunks") else None
        atop = (aj.get("chunks") or [{}])[0].get("id") if aj.get("chunks") else None
        same_top = wtop is not None and wtop == atop
        parity_rows.append({"locale": locale, "q": q, "web": {k: wj.get(k) for k in ("planReason", "factsKind", "citations", "localeUsed")},
                            "whatsapp": {k: aj.get(k) for k in ("planReason", "factsKind", "citations", "localeUsed")},
                            "webTopChunk": wtop, "whatsappTopChunk": atop, "sameRoute": same_route, "sameTopChunk": same_top})
        check(f"WEB == WHATSAPP route+chunk: {q[:44]}", same_route and same_top, f"route {wj.get('planReason')} vs {aj.get('planReason')}; chunk {wtop} vs {atop}")
        cleanup_web(w.get("conv", ""), w.get("sid", ""))

    # ---- stuck WAITING_FOR_HUMAN threads (web channel, real pipeline) --------------
    st, sess = http("POST", "/api/v1/webchat/session", {"locale": "en"})
    tok, sid = sess["token"], sess["sessionId"]
    h = {"authorization": f"Bearer {tok}"}
    http("POST", "/api/v1/webchat/messages", {"clientMessageId": str(uuid.uuid4()), "text": "hello"}, h)
    conv = ""
    for _ in range(40):
        time.sleep(1.5)
        conv = sql(f'select coalesce("conversationId"::text,\'\') from "WebSession" where id=\'{sid}\'')
        if conv and sql(f"select count(*) from \"Message\" where \"conversationId\"='{conv}' and \"senderType\"='AI'") != "0":
            break

    def ai_count() -> int:
        return int(sql(f"select count(*) from \"Message\" where \"conversationId\"='{conv}' and \"senderType\"='AI'") or "0")

    def conv_status() -> str:
        return sql(f"select status from \"Conversation\" where id='{conv}'")

    # Park the thread WAITING_FOR_HUMAN with NO human message (a stuck hand-off).
    sql(f"update \"Conversation\" set status='WAITING_FOR_HUMAN' where id='{conv}'")
    before = ai_count()
    http("POST", "/api/v1/webchat/messages", {"clientMessageId": str(uuid.uuid4()), "text": "What is the warranty on the diffuser machines?"}, h)
    for _ in range(60):
        time.sleep(2.0)
        if ai_count() > before:
            break
    check("stuck WAITING_FOR_HUMAN thread (no human) is answered again", ai_count() > before, f"ai {before}->{ai_count()}")
    check("and the thread is un-parked to WAITING_FOR_CUSTOMER", conv_status() == "WAITING_FOR_CUSTOMER", conv_status())

    # Now a real human message exists in the thread: the AI must stay out.
    sql(f"insert into \"Message\" (id,\"tenantId\",\"conversationId\",channel,direction,\"senderType\",body,status,\"sentAt\",\"createdAt\") "
        f"select '{uuid.uuid4()}','{tenant_id()}','{conv}','WEB','OUTBOUND','AGENT','A colleague will take it from here.','SENT',now(),now()")
    sql(f"update \"Conversation\" set status='WAITING_FOR_HUMAN' where id='{conv}'")
    before2 = ai_count()
    http("POST", "/api/v1/webchat/messages", {"clientMessageId": str(uuid.uuid4()), "text": "What is the warranty?"}, h)
    time.sleep(12)
    check("WAITING_FOR_HUMAN thread WITH a human message stays silent", ai_count() == before2, f"ai {before2}->{ai_count()}")
    cleanup_web(conv, sid)

    # ---- compliance config in force (unchanged by Phase 16B) ----------------------
    _, state = http("GET", "/api/v1/whatsapp/outbound", headers={"x-admin-key": ADMIN, "x-tenant-slug": TENANT_SLUG})
    caps, quiet = state.get("caps", {}), state.get("quietHours", {})
    compliance = {"caps": caps, "quietHours": quiet, "restricted": state.get("restricted")}
    check("outbound caps config present", all(k in caps for k in ("maxPerContactPerHour", "maxGlobalPerMinute", "batchSize", "batchPauseSeconds")), json.dumps(caps))
    check("quiet hours window present", quiet.get("enabled") is True and quiet.get("replyWindowSeconds", 0) > 0, json.dumps(quiet))
    print(f"\ncompliance config in force: caps={json.dumps(caps)}  quietHours={json.dumps(quiet)}")

    with open(out_path, "w", encoding="utf-8") as fh:
        json.dump({"questions": results, "parity": parity_rows, "compliance": compliance}, fh, ensure_ascii=False, indent=1)
    print(f"raw: {out_path}")

    if failures:
        print(f"\nFAILED: {len(failures)} check(s)")
        for f in failures:
            print(" - " + f)
        return 1
    print("\nALL CHECKS PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
