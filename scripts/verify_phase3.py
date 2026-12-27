#!/usr/bin/env python3
"""
Phase 3 acceptance: Customer 360 profile, ownership validation, identity
verification, identity merge, explicit session provisioning.

Every row it creates lives under throwaway tenants/customers that are removed at
the end, except the merge test which runs inside the throwaway tenant as well.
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
import uuid

ROOT = "/Users/hossam/DrScent_AI"
API = "http://127.0.0.1:9200"

env = {}
for line in open(f"{ROOT}/.env").read().splitlines():
    if line and not line.startswith("#") and "=" in line:
        k, v = line.split("=", 1)
        env[k.strip()] = v.strip()
ADMIN, SECRET = env["ADMIN_API_KEY"], env["WAHA_WEBHOOK_SECRET"]
PGUSER, PGDB = env["PG_USER"], env["PG_DB"]

results: list[tuple[str, bool]] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    results.append((name, ok))
    print(("OK   " if ok else "FAIL ") + f"{name:<56} {detail}")


def http(method, path, headers=None, body=None, raw=None, timeout=30):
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


def psql(sql: str) -> str:
    out = subprocess.run(
        ["docker", "exec", "drscent-postgres", "psql", "-U", PGUSER, "-d", PGDB, "-tAc", sql],
        capture_output=True, text=True,
    )
    return (out.stdout or out.stderr).strip()


def q(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def signed(event: dict) -> tuple[bytes, dict]:
    raw = json.dumps(event).encode()
    sig = hmac.new(SECRET.encode(), raw, hashlib.sha512).hexdigest()
    return raw, {"X-Webhook-Hmac": sig, "X-Webhook-Hmac-Algorithm": "sha512"}


def webhook_customer(phone: str, session: str = "session_01mavjsaqakqpg0sfbthhxe4vf") -> str:
    """Delivers a signed inbound message and returns the auto-created customer id."""
    ev = {
        "id": f"evt_p3_{secrets.token_hex(8)}",
        "timestamp": int(time.time() * 1000),
        "event": "message",
        "session": session,
        "me": {"id": "971566609086@c.us"},
        "payload": {
            "id": f"false_{phone}@c.us_{secrets.token_hex(6)}",
            "timestamp": int(time.time()),
            "from": f"{phone}@c.us",
            "to": "971566609086@c.us",
            "fromMe": False,
            "body": "مرحبا، أين طلبي؟",
            "hasMedia": False,
            "ack": 1,
        },
    }
    raw, hdr = signed(ev)
    http("POST", "/api/v1/webhooks/waha", hdr, raw=raw)
    for _ in range(10):
        time.sleep(2)
        found = psql('select id from "Customer" where "identityKey" = ' + q(phone))
        if found:
            return found
    return ""


def main() -> int:
    code, tenants = http("GET", "/api/v1/tenants", {"x-admin-key": ADMIN})
    if code != 200:
        print("cannot list tenants:", code)
        return 1
    tenant = tenants[0]["id"]
    H = {"x-admin-key": ADMIN, "x-tenant-id": tenant}
    TH = {"x-tenant-id": tenant}

    # a throwaway second tenant proves ownership isolation
    slug = f"p3-{secrets.token_hex(3)}"
    code, other = http("POST", "/api/v1/tenants", {"x-admin-key": ADMIN}, {"slug": slug, "name": "Phase 3 isolation tenant"})
    check("create isolation tenant", code == 201, str(code))
    other_tenant = other["id"]
    OH = {"x-admin-key": ADMIN, "x-tenant-id": other_tenant}

    # ---------------------------------------------------------------- customers
    # Two ways a customer appears: an admin types one in (already verified by that
    # act) or a stranger messages the business (PENDING until a human confirms).
    code, admin_created = http("POST", "/api/v1/customers", TH, {"phoneNumber": f"+9715{secrets.randbelow(90000)+10000}11", "fullName": "Admin Created Probe", "preferredLanguage": "ar"})
    check("admin-created customer", code == 201, str(code))
    admin_status = psql('select status from "Customer" where id = ' + q(admin_created["id"]))
    check("admin-created customer counts as verified", admin_status == "ACTIVE", admin_status)

    phone = f"9715{secrets.randbelow(90000) + 10000}44"
    customer = webhook_customer(phone)
    check("auto-discovered sender becomes a customer", bool(customer), customer[:8] if customer else "none")
    status = psql('select status from "Customer" where id = ' + q(customer)) if customer else ""
    check("auto-discovered sender is NOT auto-verified", status == "PENDING", status or "missing")

    # ---------------------------------------------------------------- profile
    code, profile = http("GET", f"/api/v1/customers/{customer}", TH)
    ok_profile = (
        code == 200
        and profile["customer"]["identity"]["key"] == phone
        and profile["customer"]["status"] == "PENDING"
        and "integrations" in profile
    )
    check("GET customer 360 profile", ok_profile, f"{code} sections={sorted(profile.keys()) if isinstance(profile, dict) else '?'}")
    check("profile says commerce is not connected (no fake data)",
          profile.get("integrations", {}).get("commerce", {}).get("status") == "not_connected", "")

    code, _ = http("GET", "/api/v1/customers/not-a-uuid", TH)
    check("profile with malformed id -> 400", code == 400, str(code))
    code, _ = http("GET", f"/api/v1/customers/{uuid.uuid4()}", TH)
    check("profile with unknown id -> 404", code == 404, str(code))

    # ---------------------------------------------------------------- ownership
    code, other_customer = http("POST", "/api/v1/customers", OH, {"phoneNumber": f"+9715{secrets.randbelow(90000)+10000}22", "preferredLanguage": "en"})
    check("create customer in the other tenant", code == 201, str(code))
    code, _ = http("GET", f"/api/v1/customers/{other_customer['id']}", TH)
    check("cross-tenant profile read -> 404", code == 404, str(code))
    code, _ = http("GET", f"/api/v1/customers/{customer}", OH)
    check("reverse cross-tenant read -> 404", code == 404, str(code))

    # ---------------------------------------------------------------- conversations + messages
    conv = psql('select id from "Conversation" where "customerId" = ' + q(customer) + " limit 1")
    check("conversation exists for the customer", bool(conv), conv[:8] if conv else "none")

    code, convs = http("GET", f"/api/v1/customers/{customer}/conversations", TH)
    check("list customer conversations", code == 200 and len(convs["items"]) >= 1, f"{code} n={len(convs.get('items', [])) if isinstance(convs, dict) else '?'}")
    if convs.get("items"):
        item = convs["items"][0]
        check("conversation row carries a message count", item["messageCount"] >= 1, f"messages={item['messageCount']}")

    code, msgs = http("GET", f"/api/v1/conversations/{conv}/messages", TH)
    check("list conversation messages", code == 200 and len(msgs["items"]) >= 1, f"{code} n={len(msgs.get('items', [])) if isinstance(msgs, dict) else '?'}")
    code, _ = http("GET", f"/api/v1/conversations/{conv}/messages", OH)
    check("cross-tenant conversation read -> 404", code == 404, str(code))

    # ---------------------------------------------------------------- verification
    code, _ = http("POST", f"/api/v1/customers/{customer}/verify", TH, {"note": "no admin key"})
    check("verify without admin key -> 401", code == 401, str(code))
    code, verified = http("POST", f"/api/v1/customers/{customer}/verify", H, {"note": "confirmed on a call"})
    check("verify a PENDING customer", code == 201 or code == 200, f"{code} {verified}")
    check("customer is ACTIVE after verification", psql('select status from "Customer" where id = ' + q(customer)) == "ACTIVE", "")
    audit = psql("select count(*) from \"AuditLog\" where action = 'customer.verified' and \"resourceId\" = " + q(customer))
    check("verification is audited", audit == "1", f"{audit} audit row(s)")
    code, again = http("POST", f"/api/v1/customers/{customer}/verify", H, {})
    check("verify is idempotent", code in (200, 201) and again.get("alreadyVerified") is True, str(again))

    # ---------------------------------------------------------------- merge (lid -> verified)
    lid_id = str(secrets.randbelow(10**12))
    ev2 = {
        "id": f"evt_p3lid_{secrets.token_hex(8)}", "timestamp": int(time.time() * 1000), "event": "message",
        "session": "session_01mavjsaqakqpg0sfbthhxe4vf", "me": {"id": "971566609086@c.us"},
        "payload": {"id": f"false_{lid_id}@lid_{secrets.token_hex(6)}", "timestamp": int(time.time()),
                    "from": f"{lid_id}@lid", "to": "971566609086@c.us", "fromMe": False,
                    "body": "مرحبا من هوية خاصة", "hasMedia": False, "ack": 1},
    }
    raw2, hdr2 = signed(ev2)
    http("POST", "/api/v1/webhooks/waha", hdr2, raw=raw2)
    lid_customer = ""
    for _ in range(10):
        time.sleep(2)
        lid_customer = psql('select id from "Customer" where "identityKey" = ' + q(f"lid:{lid_id}"))
        if lid_customer:
            break
    check("LID identity customer created by the inbound path", bool(lid_customer), lid_customer[:8] if lid_customer else "none")

    code, merged = http("POST", f"/api/v1/customers/{customer}/merge", H,
                        {"sourceCustomerId": lid_customer, "reason": "same person, verified on the phone"})
    check("merge lid -> verified customer", code == 201 or code == 200, f"{code} {json.dumps(merged)[:90] if isinstance(merged, dict) else merged}")
    check("source identity row removed", psql('select count(*) from "Customer" where id = ' + q(lid_customer)) == "0", "")
    check("conversations moved with the identity", psql('select count(*) from "Conversation" where "customerId" = ' + q(customer)) == "2", psql('select count(*) from "Conversation" where "customerId" = ' + q(customer)))
    audit_merge = psql("select count(*) from \"AuditLog\" where action = 'customer.merged' and \"resourceId\" = " + q(customer))
    check("merge is audited", audit_merge == "1", f"{audit_merge} audit row(s)")

    # merge into an unverified target must be refused
    plain = webhook_customer(f"9715{secrets.randbelow(90000)+10000}33")
    code2, _ = http("POST", f"/api/v1/customers/{plain}/merge", H, {"sourceCustomerId": customer})
    check("merge into an unverified target -> 409", code2 == 409, str(code2))

    # ---------------------------------------------------------------- session provisioning
    code, bound = http("POST", "/api/v1/whatsapp/sessions/bind", OH, {"session": "session_01mavjsaqakqpg0sfbthhxe4vf"})
    check("binding a session already owned by another tenant -> 409", code == 409, f"{code} {json.dumps(bound)[:70] if isinstance(bound, dict) else bound}")
    code, same = http("POST", "/api/v1/whatsapp/sessions/bind", H, {"session": "session_01mavjsaqakqpg0sfbthhxe4vf"})
    check("re-binding to the same tenant is idempotent", code in (200, 201), str(code))

    # ---------------------------------------------------------------- cleanup
    for cid in [customer, plain, admin_created["id"]]:
        psql('delete from "Customer" where id = ' + q(cid))
    psql('delete from "Tenant" where id = ' + q(other_tenant))
    left = psql("select count(*) from \"Customer\" where \"identityKey\" like '" + phone + "%'")
    check("probe customers cleaned up", left == "0", f"{left} left")

    failed = [r for r in results if not r[1]]
    print(f"\nRESULT: {len(results) - len(failed)}/{len(results)} checks passed")
    if failed:
        print("FAILED:", [f[0] for f in failed])
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
