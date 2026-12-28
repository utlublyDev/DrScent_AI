#!/usr/bin/env python3
"""End-to-end verification of the WhatsApp/WAHA compliance controls.

Drives the REAL running API (signed WAHA webhooks, admin endpoints) and the REAL
Postgres/Redis (via docker exec), then cleans up every test row it created.

Covers:
  1. Opt-out (STOP) on inbound: persisted on Customer, conversation CLOSED, AuditLog
     row, nothing sent back - and a later message from the same customer is stored
     but never answered.
  2. Outbound guard blocks an opted-out customer (CUSTOMER_OPTED_OUT), including via
     the @lid admin send path.
  3. session.status reachoutTimelock (463): session pauses (WORKING stays WORKING, no
     restart), AuditLog 463 written, /health shows restricted=true, sends fail fast
     with OUTBOUND_PAUSED_TIMELOCK_463.
  4. Lifting the timelock (session.status isActive:false) clears the pause.
  5. Capping warnings (FIRST_WARNING) set warningLevel + AuditLog warning, no pause;
     CAPPED pauses as CAPPING_475.
  6. POST /api/v1/whatsapp/outbound/resume clears the pause + journals it.
  7. Per-contact cap: once allowed sends reach WHATSAPP_MAX_PER_CONTACT_PER_HOUR the
     next send is refused RATE_LIMITED_CONTACT before WAHA is called.

Usage: DRSCENT_API=http://127.0.0.1:9200 python3 scripts/verify_whatsapp_compliance.py
Exit 0 = all checks passed. Nothing is printed that contains a secret.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid

API = os.environ.get("DRSCENT_API", "http://127.0.0.1:9200")
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PG = ["docker", "exec", "drscent-postgres", "psql", "-U", "drscent", "-d", "drscent_ai", "-Atc"]
SESSION = "session_01mavjsaqakqpg0sfbthhxe4vf"
TENANT_SLUG = "dr-scent-dev"
TEST_LID = "999000111222333@lid"
RUN = uuid.uuid4().hex[:8]

failures: list[str] = []


def env_value(name: str) -> str:
    with open(os.path.join(ROOT, ".env"), "r", encoding="utf-8") as fh:
        for line in fh:
            if line.startswith(name + "="):
                return line.split("=", 1)[1].strip().strip('"')
    raise SystemExit(f"missing {name} in .env")


WEBHOOK_SECRET = env_value("WAHA_WEBHOOK_SECRET")
ADMIN_KEY = env_value("ADMIN_API_KEY")


def sql(query: str) -> str:
    out = subprocess.run(PG + [query], capture_output=True, text=True, timeout=30)
    if out.returncode != 0:
        raise RuntimeError(f"psql failed: {out.stderr[-400:]}")
    return out.stdout.strip()


def check(name: str, ok: bool, detail: str = "") -> None:
    print(("PASS  " if ok else "FAIL  ") + name + (f"  [{detail}]" if detail and not ok else ""))
    if not ok:
        failures.append(name)


def err_code(res: dict) -> str:
    """The API wraps errors as {error: {code, message, requestId}}."""
    inner = res.get("error") if isinstance(res.get("error"), dict) else res
    return str(inner.get("code") or "")


def post_json(path: str, body: dict, headers: dict[str, str]) -> tuple[int, dict]:
    data = json.dumps(body).encode()
    req = urllib.request.Request(API + path, data=data, method="POST", headers={"Content-Type": "application/json", **headers})
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            return res.status, json.loads(res.read().decode() or "{}")
    except urllib.error.HTTPError as err:
        return err.code, json.loads(err.read().decode() or "{}")


def get_json(path: str, headers: dict[str, str]) -> tuple[int, dict]:
    req = urllib.request.Request(API + path, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            return res.status, json.loads(res.read().decode() or "{}")
    except urllib.error.HTTPError as err:
        return err.code, json.loads(err.read().decode() or "{}")


def send_webhook(event: dict) -> tuple[int, dict]:
    raw = json.dumps(event, separators=(",", ":")).encode()
    signature = hmac.new(WEBHOOK_SECRET.encode(), raw, hashlib.sha512).hexdigest()
    req = urllib.request.Request(
        API + "/api/v1/webhooks/waha",
        data=raw,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "X-Webhook-Hmac": signature,
            "X-Webhook-Hmac-Algorithm": "sha512",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            return res.status, json.loads(res.read().decode() or "{}")
    except urllib.error.HTTPError as err:
        return err.code, json.loads(err.read().decode() or "{}")


def message_event(msg_id: str, text: str) -> dict:
    return {
        "id": f"test-{RUN}-{msg_id}",
        "timestamp": int(time.time() * 1000),
        "event": "message",
        "session": SESSION,
        "payload": {
            "id": f"false_{TEST_LID}_{msg_id}",
            "timestamp": int(time.time()),
            "from": TEST_LID,
            "fromMe": False,
            "body": text,
            "type": "text",
            "hasMedia": False,
        },
    }


def status_event(event_id: str, data: dict) -> dict:
    return {
        "id": f"test-{RUN}-{event_id}",
        "timestamp": int(time.time() * 1000),
        "event": "session.status",
        "session": SESSION,
        "payload": {"name": SESSION, "status": "WORKING", "data": data},
    }


def wait_processed(event_id: str, timeout: float = 20.0) -> str:
    key = f"waha:test-{RUN}-{event_id}"
    deadline = time.time() + timeout
    status = ""
    while time.time() < deadline:
        status = sql(f"SELECT status FROM \"WebhookEvent\" WHERE \"dedupeKey\"='{key}'")
        if status in ("PROCESSED", "FAILED"):
            return status
        time.sleep(0.4)
    return status or "MISSING"


def wait_until(fn, timeout: float = 10.0) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if fn():
            return True
        time.sleep(0.3)
    return False


def admin_headers() -> dict[str, str]:
    return {"x-admin-key": ADMIN_KEY, "x-tenant-slug": TENANT_SLUG}


def cleanup() -> None:
    customer_ids = sql(f"SELECT id FROM \"Customer\" WHERE \"identityKey\"='lid:999000111222333'").splitlines()
    for cid in [c for c in customer_ids if c]:
        conv_ids = sql(f"SELECT id FROM \"Conversation\" WHERE \"customerId\"='{cid}'").splitlines()
        for conv in [c for c in conv_ids if c]:
            sql(f"DELETE FROM \"Message\" WHERE \"conversationId\"='{conv}'")
            sql(f"DELETE FROM \"AuditLog\" WHERE \"resourceId\"='{conv}'")
            sql(f"DELETE FROM \"WebhookEvent\" WHERE payload::text LIKE '%{conv}%'")
        sql(f"DELETE FROM \"AuditLog\" WHERE \"actorId\"='{cid}'")
        sql(f"DELETE FROM \"WebhookEvent\" WHERE \"dedupeKey\" LIKE 'waha:false_999000111222333@lid_%'")
        sql(f"DELETE FROM \"Conversation\" WHERE \"customerId\"='{cid}'")
        sql(f"DELETE FROM \"Customer\" WHERE id='{cid}'")
    sql(f"DELETE FROM \"WebhookEvent\" WHERE \"dedupeKey\" LIKE 'waha:test-{RUN}-%'")
    sql(f"DELETE FROM \"AuditLog\" WHERE action LIKE 'whatsapp.restriction.%' AND \"createdAt\" > now() - interval '10 minutes'")
    # Redis rate-limit counters touched by the cap test (best effort; they expire anyway).
    subprocess.run(
        ["docker", "exec", "drscent-redis", "sh", "-lc", "redis-cli --scan --pattern 'wapp:out:*' | xargs -r redis-cli del"],
        capture_output=True,
        text=True,
    )
    # Reset restriction state on the session so a verification run leaves no trace.
    sql(
        "UPDATE \"WhatsAppSession\" SET \"outboundPausedAt\"=NULL, \"outboundPausedUntil\"=NULL, "
        "\"outboundPauseReason\"=NULL, \"timelockCount\"=0, \"cappingCount\"=0, \"warningLevel\"=NULL, "
        "\"restrictionUpdatedAt\"=NULL"
    )


def main() -> int:
    print(f"run={RUN} api={API}")
    cleanup()

    # --- sanity: the API + health surface are up -------------------------------
    code, health = get_json("/health", {})
    check("health 200 and carries outbound state", code == 200 and "outbound" in health, f"{code}")

    # --- 1. opt-out on inbound -------------------------------------------------
    code, res = send_webhook(message_event("opt1", "STOP"))
    check("opt-out webhook accepted", code == 202, f"{code} {res}")
    status = wait_processed("opt1")
    check("opt-out webhook processed", status == "PROCESSED", status)

    customer = sql(f"SELECT id, \"optedOutAt\" IS NOT NULL, \"optOutReason\" FROM \"Customer\" WHERE \"identityKey\"='lid:999000111222333'")
    parts = customer.split("|") if customer else []
    check("opt-out persisted on Customer (optedOutAt + reason STOP)", len(parts) == 3 and parts[1] == "t" and parts[2] == "STOP", customer)

    conv_status = sql(
        f"SELECT c.status FROM \"Conversation\" c JOIN \"Customer\" u ON u.id=c.\"customerId\" "
        "WHERE u.\"identityKey\"='lid:999000111222333' ORDER BY c.\"createdAt\" DESC LIMIT 1"
    )
    check("conversation closed on opt-out", conv_status == "CLOSED", conv_status)

    opt_audit = sql(
        f"SELECT count(*) FROM \"AuditLog\" a JOIN \"Customer\" u ON u.id::text = a.\"actorId\" "
        "WHERE a.action='customer.opted_out' AND u.\"identityKey\"='lid:999000111222333'"
    )
    check("customer.opted_out audit row written", opt_audit == "1", opt_audit)

    outbound = sql(
        "SELECT count(*) FROM \"Message\" m JOIN \"Conversation\" c ON c.id=m.\"conversationId\" "
        "JOIN \"Customer\" u ON u.id=c.\"customerId\" "
        "WHERE u.\"identityKey\"='lid:999000111222333' AND m.direction='OUTBOUND'"
    )
    check("no reply sent to the opt-out message", outbound == "0", outbound)

    # --- 1b. a later message from an opted-out customer is stored, not answered --
    code, res = send_webhook(message_event("opt2", "hello, is anyone there?"))
    status = wait_processed("opt2")
    check("later inbound from opted-out customer processed without reply", status == "PROCESSED", status)
    outbound = sql(
        "SELECT count(*) FROM \"Message\" m JOIN \"Conversation\" c ON c.id=m.\"conversationId\" "
        "JOIN \"Customer\" u ON u.id=c.\"customerId\" "
        "WHERE u.\"identityKey\"='lid:999000111222333' AND m.direction='OUTBOUND'"
    )
    check("still zero outbound after a second inbound", outbound == "0", outbound)

    # --- 2. outbound guard blocks an opted-out customer (@lid admin send path) --
    code, res = post_json("/api/v1/whatsapp/messages", {"chatId": TEST_LID, "text": "hello"}, admin_headers())
    check("opted-out customer blocked with CUSTOMER_OPTED_OUT", code == 400 and err_code(res) == "CUSTOMER_OPTED_OUT", f"{code} {res}")

    # --- 3. 463 reachout timelock via session.status -----------------------------
    ends = int(time.time()) + 3600
    code, res = send_webhook(status_event("tl-on", {"reachoutTimelock": {"enforcementType": "RESTRICT_ALL_COMPANIONS", "isActive": True, "timeEnforcementEnds": ends}}))
    status = wait_processed("tl-on")
    check("timelock session.status processed", status == "PROCESSED", status)

    row = sql(f"SELECT \"outboundPauseReason\", \"timelockCount\", status FROM \"WhatsAppSession\" WHERE \"externalId\"='{SESSION}'")
    check("session paused TIMELOCK_463 with count 1, status still WORKING", row == "TIMELOCK_463|1|WORKING", row)

    audit463 = sql(f"SELECT count(*) FROM \"AuditLog\" WHERE action='whatsapp.restriction.463' AND \"createdAt\" > now() - interval '2 minutes'")
    check("AuditLog whatsapp.restriction.463 written", int(audit463 or "0") >= 1, audit463)

    code, health = get_json("/health", {})
    outbound_state = health.get("outbound", {})
    check("health shows outbound restricted=true", outbound_state.get("restricted") is True, json.dumps(outbound_state)[:200])

    # The opt-out check runs before the pause check, so clear the test customer's opt-out
    # to isolate the paused-send refusal (the opt-out block was already proven above).
    sql("UPDATE \"Customer\" SET \"optedOutAt\"=NULL, \"optOutReason\"=NULL WHERE \"identityKey\"='lid:999000111222333'")
    code, res = post_json("/api/v1/whatsapp/messages", {"chatId": TEST_LID, "text": "hello"}, admin_headers())
    check("send while paused fails fast OUTBOUND_PAUSED_TIMELOCK_463", code == 400 and err_code(res) == "OUTBOUND_PAUSED_TIMELOCK_463", f"{code} {res}")

    code, state = get_json("/api/v1/whatsapp/outbound", admin_headers())
    check("GET /whatsapp/outbound reports restricted", code == 200 and state.get("restricted") is True, f"{code}")

    # --- 4. lifting the timelock clears the pause -------------------------------
    code, res = send_webhook(status_event("tl-off", {"reachoutTimelock": {"enforcementType": "DEFAULT", "isActive": False, "timeEnforcementEnds": None}}))
    status = wait_processed("tl-off")
    check("timelock-lift session.status processed", status == "PROCESSED", status)
    row = sql(f"SELECT COALESCE(\"outboundPauseReason\",''), status FROM \"WhatsAppSession\" WHERE \"externalId\"='{SESSION}'")
    check("pause cleared, session still WORKING", row == "|WORKING", row)

    # --- 5. capping warnings + CAPPED ---------------------------------------------
    code, res = send_webhook(status_event("cap-warn", {"messageCapping": {"cappingStatus": "FIRST_WARNING", "totalQuota": 1000, "usedQuota": 640, "cycleStart": ends - 3600, "cycleEnd": ends + 3600}}))
    status = wait_processed("cap-warn")
    row = sql(f"SELECT COALESCE(\"warningLevel\",''), COALESCE(\"outboundPauseReason\",'') FROM \"WhatsAppSession\" WHERE \"externalId\"='{SESSION}'")
    check("FIRST_WARNING sets warningLevel, no pause", status == "PROCESSED" and row == "FIRST_WARNING|", f"{status} {row}")

    audit_warn = sql("SELECT count(*) FROM \"AuditLog\" WHERE action='whatsapp.restriction.warning' AND \"createdAt\" > now() - interval '2 minutes'")
    check("AuditLog whatsapp.restriction.warning written", int(audit_warn or "0") >= 1, audit_warn)

    # 5b. resume with warning set must not be required; verify warning lowers caps later (unit tested)

    code, res = send_webhook(status_event("cap-on", {"messageCapping": {"cappingStatus": "CAPPED", "totalQuota": 1000, "usedQuota": 1000, "cycleStart": ends - 3600, "cycleEnd": ends + 3600}}))
    status = wait_processed("cap-on")
    row = sql(f"SELECT \"outboundPauseReason\", \"cappingCount\", status FROM \"WhatsAppSession\" WHERE \"externalId\"='{SESSION}'")
    check("CAPPED pauses CAPPING_475 with count 1, session WORKING", status == "PROCESSED" and row == "CAPPING_475|1|WORKING", f"{status} {row}")

    audit475 = sql("SELECT count(*) FROM \"AuditLog\" WHERE action='whatsapp.restriction.475' AND \"createdAt\" > now() - interval '2 minutes'")
    check("AuditLog whatsapp.restriction.475 written", int(audit475 or "0") >= 1, audit475)

    # --- 6. admin resume endpoint ------------------------------------------------
    code, res = post_json("/api/v1/whatsapp/outbound/resume", {}, admin_headers())
    check("POST /whatsapp/outbound/resume resumes 1 session", code == 200 and res.get("resumed") == 1, f"{code} {res}")
    row = sql(f"SELECT COALESCE(\"outboundPauseReason\",''), status FROM \"WhatsAppSession\" WHERE \"externalId\"='{SESSION}'")
    check("resume cleared the pause, session never restarted", row == "|WORKING", row)

    # --- 7. per-contact cap (real guard, blocked before WAHA) --------------------
    # Remove the opt-out first: the cap test is about a customer that MAY be messaged.
    sql("UPDATE \"Customer\" SET \"optedOutAt\"=NULL, \"optOutReason\"=NULL WHERE \"identityKey\"='lid:999000111222333'")
    sql("UPDATE \"WhatsAppSession\" SET \"warningLevel\"=NULL")
    codes: list[str] = []
    for i in range(11):
        code, res = post_json("/api/v1/whatsapp/messages", {"chatId": TEST_LID, "text": f"cap probe {i}"}, admin_headers())
        codes.append(err_code(res) or str(code))
    check("per-contact cap refuses the 7th send with RATE_LIMITED_CONTACT", "RATE_LIMITED_CONTACT" in codes, ",".join(codes))
    first_cap = next((i for i, c in enumerate(codes) if c == "RATE_LIMITED_CONTACT"), -1)
    check("exactly 6 sends passed the cap before it tripped", first_cap == 6, f"first_cap={first_cap} codes={codes}")

    cleanup()
    print()
    if failures:
        print(f"FAILED: {len(failures)} check(s)")
        for f in failures:
            print(" - " + f)
        return 1
    print("ALL CHECKS PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
