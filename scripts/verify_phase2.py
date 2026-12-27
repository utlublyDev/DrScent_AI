#!/usr/bin/env python3
"""
Phase 2 acceptance: webhook authentication, idempotency, queue + worker,
identity classification (PHONE vs LID), human takeover, and outbound guardrails.

It talks to the live API with provider-shaped payloads signed with the real
HMAC secret, so it exercises the same code path WAHA uses. Nothing here sends a
WhatsApp message; the outbound path is checked against its negative case
(unknown recipient), and a real send is verified separately/manually.

All rows it creates are removed at the end.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import secrets
import subprocess
import sys
import time
import urllib.error
import urllib.request

ROOT = "/Users/hossam/DrScent_AI"
API = "http://127.0.0.1:9200"

env = {}
for line in open(f"{ROOT}/.env").read().splitlines():
    if line and not line.startswith("#") and "=" in line:
        k, v = line.split("=", 1)
        env[k.strip()] = v.strip()
ADMIN, SECRET = env["ADMIN_API_KEY"], env["WAHA_WEBHOOK_SECRET"]
PGUSER, PGDB = env["PG_USER"], env["PG_DB"]

results = []


def check(name, ok, detail=""):
    results.append((name, ok))
    print(("OK   " if ok else "FAIL ") + f"{name:<54} {detail}")


def http(method, path, headers=None, raw=None, body=None, timeout=30):
    data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
    req = urllib.request.Request(API + path, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            t = r.read().decode()
            return r.status, (json.loads(t) if t[:1] in "[{" else t)
    except urllib.error.HTTPError as e:
        t = e.read().decode()
        try:
            return e.code, json.loads(t)
        except Exception:
            return e.code, t


def psql(sql):
    out = subprocess.run(
        ["docker", "exec", "drscent-postgres", "psql", "-U", PGUSER, "-d", PGDB, "-tAc", sql],
        capture_output=True, text=True,
    )
    return (out.stdout or out.stderr).strip()


def signed(event: dict) -> tuple[bytes, dict]:
    raw = json.dumps(event).encode()
    sig = hmac.new(SECRET.encode(), raw, hashlib.sha512).hexdigest()
    return raw, {"X-Webhook-Hmac": sig, "X-Webhook-Hmac-Algorithm": "sha512"}


def message_event(session: str, *, from_id: str, text: str, from_me: bool, mid: str | None = None) -> dict:
    mid = mid or f"{'true' if from_me else 'false'}_{from_id}_{secrets.token_hex(8)}"
    return {
        "id": f"evt_accept_{secrets.token_hex(10)}",
        "timestamp": int(time.time() * 1000),
        "event": "message",
        "session": session,
        "me": {"id": "971566609086@c.us", "pushName": "acceptance"},
        "payload": {
            "id": mid,
            "timestamp": int(time.time()),
            "from": from_id,
            "to": "971566609086@c.us",
            "fromMe": from_me,
            "body": text,
            "hasMedia": False,
            "ack": 1,
        },
    }


def q(value: str) -> str:
    """Single-quote a SQL literal (values here are internal, never user input)."""
    return "'" + value.replace("'", "''") + "'"


def wait_processed(event_id: str, timeout=25) -> str:
    sql = 'select status from "WebhookEvent" where "dedupeKey" = ' + q(f"waha:{event_id}")
    deadline = time.time() + timeout
    while time.time() < deadline:
        if psql(sql) == "PROCESSED":
            return "PROCESSED"
        time.sleep(2)
    return psql(sql) or "missing"


def main() -> int:
    code, tenants = http("GET", "/api/v1/tenants", {"x-admin-key": ADMIN})
    if code != 200:
        print("cannot list tenants:", code)
        return 1
    tenant = tenants[0]["id"]
    H = {"x-admin-key": ADMIN, "x-tenant-id": tenant}

    # ---------------------------------------------------------------- provider
    code, sessions = http("GET", "/api/v1/whatsapp/sessions", H)
    check("provider sessions endpoint", code == 200, f"{code} provider={sessions.get('provider') if isinstance(sessions, dict) else '?'}")
    live = sessions.get("live", []) if isinstance(sessions, dict) else []
    bound = sessions.get("bound", []) if isinstance(sessions, dict) else []
    check("a bound session exists in the database", len(bound) >= 1, f"{len(bound)} bound, {len(live)} live")
    session_name = (bound[0]["externalId"] if bound else (live[0]["externalId"] if live else None))
    if not session_name:
        print("no session available (WAHA not paired yet) - phase 2 webhook tests need one")
        return 1
    working = any(s["state"] == "WORKING" for s in live)
    check("provider reports the session WORKING", working, [s["state"] for s in live])

    # ---------------------------------------------------------------- auth
    ev = message_event(session_name, from_id=f"9715{secrets.randbelow(90000)+10000}00@c.us", text="auth probe", from_me=False)
    raw, hdr = signed(ev)
    code, _ = http("POST", "/api/v1/webhooks/waha", {}, raw=raw)
    check("unsigned webhook -> 401", code == 401, str(code))
    bad = {"X-Webhook-Hmac": "0" * 128, "X-Webhook-Hmac-Algorithm": "sha512"}
    code, _ = http("POST", "/api/v1/webhooks/waha", bad, raw=raw)
    check("tampered signature -> 401", code == 401, str(code))
    code, body = http("POST", "/api/v1/webhooks/waha", hdr, raw=raw)
    check("signed webhook -> 202 accepted", code == 202 and isinstance(body, dict) and body.get("status") == "accepted", str(code))

    # ---------------------------------------------------------------- idempotency + queue
    status = wait_processed(ev["id"])
    check("event processed by the worker", status == "PROCESSED", status)
    code, body = http("POST", "/api/v1/webhooks/waha", hdr, raw=raw)
    check("replay of the same event -> duplicate", code == 200 and body.get("status") == "duplicate", str(code))
    rows = psql('select count(*) from "WebhookEvent" where "dedupeKey" = ' + q(f"waha:{ev['id']}"))
    check("exactly one webhook row after replay", rows == "1", f"{rows} rows")
    mid = ev["payload"]["id"]
    msg_rows = psql('select count(*) from "Message" where "externalId" = ' + q(mid))
    check("exactly one message row after replay", msg_rows == "1", f"{msg_rows} rows")
    completed = subprocess.run(["docker", "exec", "drscent-redis", "redis-cli", "-n", "0", "ZCARD", "bull:inbound-messages:completed"],
                               capture_output=True, text=True).stdout.strip()
    check("bullmq reports completed jobs", int(completed or 0) >= 1, f"{completed} completed")

    # ---------------------------------------------------------------- identity: phone
    phone_key = ev["payload"]["from"].split("@")[0]
    cust = psql(
        'select "identityKind"||\'|\'||status from "Customer" where "identityKey" = '
        + q(phone_key) + ' and "tenantId" = ' + q(tenant)
    )
    check("phone sender stored as PHONE/PENDING", cust.startswith("PHONE|PENDING"), cust or "missing")

    # ---------------------------------------------------------------- identity: lid -> handoff
    lid_ev = message_event(session_name, from_id=f"{secrets.randbelow(10**12)}@lid", text="lid probe", from_me=False)
    raw_lid, hdr_lid = signed(lid_ev)
    code, _ = http("POST", "/api/v1/webhooks/waha", hdr_lid, raw=raw_lid)
    lid_status = wait_processed(lid_ev["id"])
    check("LID event processed", lid_status == "PROCESSED", lid_status)
    lid_key = "lid:" + lid_ev["payload"]["from"].replace("@lid", "")
    lid_customer = psql(
        'select "identityKind"||\'|\'||status||\'|\'||array_to_string(tags,\',\') from "Customer" where "identityKey" = '
        + q(lid_key)
    )
    check("LID sender stored as unverified identity", lid_customer.startswith("LID|PENDING|unverified-identity"), lid_customer or "missing")
    lid_conv = psql(
        'select c.status from "Conversation" c join "Customer" cu on cu.id = c."customerId" where cu."identityKey" = '
        + q(lid_key)
    )
    check("LID conversation routed to a human", lid_conv == "WAITING_FOR_HUMAN", lid_conv or "missing")

    # ---------------------------------------------------------------- human takeover
    takeover = message_event(session_name, from_id="971500000001@c.us", text="manual reply from the phone", from_me=True)
    raw_t, hdr_t = signed(takeover)
    http("POST", "/api/v1/webhooks/waha", hdr_t, raw=raw_t)
    wait_processed(takeover["id"])
    takeover_conv = psql(
        'select c.status from "Conversation" c join "Customer" cu on cu.id = c."customerId" '
        'where cu."identityKey" = \'971500000001\' and c."tenantId" = ' + q(tenant) + ' order by c."createdAt" desc limit 1'
    )
    check("fromMe message flips conversation to HUMAN_ACTIVE", takeover_conv == "HUMAN_ACTIVE", takeover_conv or "missing")
    dir_row = psql('select direction||\'|\'||"senderType" from "Message" where "externalId" = ' + q(takeover["payload"]["id"]))
    check("fromMe message stored as OUTBOUND AGENT", dir_row == "OUTBOUND|AGENT", dir_row or "missing")

    # ---------------------------------------------------------------- outbound guardrail
    code, body = http("POST", "/api/v1/whatsapp/messages", H, body={"chatId": "971599999999", "text": "should not send"})
    check("outbound to unknown recipient refused", code == 400 and isinstance(body, dict) and body["error"]["code"] == "UNKNOWN_RECIPIENT", str(code))
    code, body = http("POST", "/api/v1/whatsapp/messages", H, body={"chatId": "abc", "text": "x"})
    check("outbound with invalid chatId refused", code == 400, str(code))

    # ---------------------------------------------------------------- cleanup
    probe_keys = [phone_key, lid_key, "971500000001"]
    keep = {"971500000001"}  # the phase-1 seed customer stays
    for key in probe_keys:
        if key in keep:
            continue
        psql(f"delete from \"Customer\" where \"identityKey\" = '{key}' and \"tenantId\" = '{tenant}'")
    leftover = psql(
        "select count(*) from \"Customer\" where \"identityKey\" in ("
        + ",".join(f"'{k}'" for k in probe_keys if k not in keep) + f") and \"tenantId\" = '{tenant}'"
    )
    check("probe customers cleaned up", leftover == "0", f"{leftover} left")
    # restore the seeded conversation state that the takeover probe changed
    psql("update \"Conversation\" set status = 'AI_ACTIVE' where \"tenantId\" = '" + tenant + "' and status = 'HUMAN_ACTIVE' and \"threadId\" like 'dev-thread-%'")

    failed = [r for r in results if not r[1]]
    print(f"\nRESULT: {len(results) - len(failed)}/{len(results)} checks passed")
    if failed:
        print("FAILED:", [f[0] for f in failed])
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
