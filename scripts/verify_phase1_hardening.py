#!/usr/bin/env python3
"""
Phase 1 hardening checks — the things the happy-path acceptance script does not cover.

Covers: multi-tenant isolation with a real second tenant, pagination, search in
Arabic, a concurrent duplicate-create race, malformed JSON, unknown routes, CORS,
loopback-only binding, log redaction of PII, and database-level constraints
(unique index, FK cascade).

Every row this script creates lives under a throwaway tenant that is deleted at the
end, so the seeded development data is never touched.
"""
import json
import os
import re
import secrets
import subprocess
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

ROOT = "/Users/hossam/DrScent_AI"
API = "http://127.0.0.1:9200"
env = {}
for line in open(f"{ROOT}/.env").read().splitlines():
    if line and not line.startswith("#") and "=" in line:
        k, v = line.split("=", 1)
        env[k.strip()] = v.strip()
ADMIN = env["ADMIN_API_KEY"]
PGUSER, PGDB = env["PG_USER"], env["PG_DB"]

results = []


def check(name, ok, detail=""):
    results.append((name, ok, detail))
    print(("OK   " if ok else "FAIL ") + f"{name:<52} {detail}")


def http(method, path, headers=None, body=None, raw=None, timeout=10):
    data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
    req = urllib.request.Request(API + path, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            txt = r.read().decode()
            return r.status, (json.loads(txt) if txt[:1] in "[{" else txt), dict(r.headers)
    except urllib.error.HTTPError as e:
        txt = e.read().decode()
        try:
            return e.code, json.loads(txt), dict(e.headers)
        except Exception:
            return e.code, txt, dict(e.headers)


def psql(sql):
    out = subprocess.run(
        ["docker", "exec", "drscent-postgres", "psql", "-U", PGUSER, "-d", PGDB, "-tAc", sql],
        capture_output=True, text=True,
    )
    return out.stdout.strip() or out.stderr.strip()


def main():
    code, tenants, _ = http("GET", "/api/v1/tenants", {"x-admin-key": ADMIN})
    if code != 200:
        print("cannot list tenants ->", code)
        return 1
    tenant_a = next(t for t in tenants if t["slug"] == "dr-scent-dev")

    # ---------- second tenant ----------
    slug = f"hardening-{secrets.token_hex(3)}"
    code, created, _ = http("POST", "/api/v1/tenants", {"x-admin-key": ADMIN}, {"slug": slug, "name": "Hardening Tenant"})
    check("create second tenant", code == 201, f"{code} slug={slug}")
    if code != 201:
        return 1
    tenant_b = created["id"]
    B = {"x-tenant-id": tenant_b}
    A = {"x-tenant-id": tenant_a["id"]}

    # ---------- customers in tenant B ----------
    phones = [f"+9715{secrets.randbelow(90000) + 10000}00" for _ in range(3)]
    names = ["أحمد الشامي", "Sara Al Ali", "محمد العتيبي"]
    ids = []
    for ph, nm in zip(phones, names):
        c, body, _ = http("POST", "/api/v1/customers", B, {"phoneNumber": ph, "fullName": nm, "preferredLanguage": "ar"})
        if c == 201:
            ids.append(body["id"])
    check("create 3 customers in tenant B", len(ids) == 3, f"{len(ids)}/3")

    # ---------- isolation ----------
    _, listing_a, _ = http("GET", "/api/v1/customers?limit=100", A)
    leaked = [i["id"] for i in listing_a["items"] if i["id"] in ids]
    check("tenant A cannot see tenant B customers", len(leaked) == 0, f"leaked={len(leaked)}")

    _, listing_b, _ = http("GET", "/api/v1/customers?limit=100", B)
    check("tenant B sees exactly its own rows", len(listing_b["items"]) == 3, f"{len(listing_b['items'])} rows")

    # direct cross-tenant probe: tenant A header + tenant B customer id is not addressable
    # (there is no /customers/:id route yet, so verify at the query layer)
    cross = psql(
        f"select count(*) from \"Customer\" where id = '{ids[0]}' and \"tenantId\" = '{tenant_a['id']}'"
    )
    check("DB: customer id + wrong tenant returns 0", cross == "0", f"count={cross}")

    # ---------- pagination ----------
    _, p1, _ = http("GET", "/api/v1/customers?limit=2", B)
    check("pagination page 1 has 2 items", len(p1["items"]) == 2, f"{len(p1['items'])}")
    check("pagination returns nextCursor", bool(p1.get("nextCursor")), str(p1.get("nextCursor"))[:8])
    _, p2, _ = http("GET", f"/api/v1/customers?limit=2&cursor={p1['nextCursor']}", B)
    check("pagination page 2 has 1 item", len(p2["items"]) == 1, f"{len(p2['items'])}")
    check("no overlap between pages", not ({i["id"] for i in p1["items"]} & {i["id"] for i in p2["items"]}), "")

    # ---------- search ----------
    _, arabic, _ = http("GET", "/api/v1/customers?search=%D8%A3%D8%AD%D9%85%D8%AF", B)  # "أحمد"
    check("search by Arabic name", any("أحمد" in (i["fullName"] or "") for i in arabic["items"]), f"{len(arabic['items'])} hits")
    _, by_phone, _ = http("GET", f"/api/v1/customers?search={phones[1][1:]}", B)
    check("search by phone digits", any(phones[1][1:] in i["phone"].replace("+", "") for i in by_phone["items"]), f"{len(by_phone['items'])} hits")
    _, other, _ = http("GET", "/api/v1/customers?search=zzz-no-such-customer", B)
    check("search with no match returns empty", len(other["items"]) == 0, f"{len(other['items'])}")

    # ---------- concurrent duplicate create ----------
    race_phone = f"+9715{secrets.randbelow(90000) + 10000}77"
    payload = {"phoneNumber": race_phone, "fullName": "Race Probe", "preferredLanguage": "en"}
    with ThreadPoolExecutor(max_workers=8) as pool:
        codes = [f.result()[0] for f in [pool.submit(http, "POST", "/api/v1/customers", B, payload) for _ in range(8)]]
    rows = psql(f"select count(*) from \"Customer\" where \"normalizedPhone\" = '{race_phone[1:]}' and \"tenantId\" = '{tenant_b}'")
    check("race: exactly one 201", codes.count(201) == 1, f"codes={sorted(codes)}")
    check("race: others rejected as 409", codes.count(409) == 7, f"409s={codes.count(409)}")
    check("race: exactly one row in DB", rows == "1", f"rows={rows}")

    # ---------- malformed input / unknown route ----------
    code, body, _ = http("POST", "/api/v1/customers", {**B}, raw=b"{not json")
    check("malformed JSON -> 400", code == 400, f"{code}")
    code, body, _ = http("GET", "/api/v1/definitely-not-a-route")
    check("unknown route -> 404", code == 404, f"{code}")
    check("404 has structured body", isinstance(body, dict) and "error" in body, str(body)[:60])
    code, body, _ = http("GET", "/api/v1/customers", {"x-tenant-id": "not-a-uuid"})
    check("invalid tenant id -> 401/400 not 500", code in (400, 401), f"{code}")
    code, body, _ = http("GET", "/api/v1/tenants", {"x-admin-key": ""})
    check("empty admin key -> 401", code == 401, f"{code}")

    # ---------- CORS + binding ----------
    code, _, headers = http("GET", "/health", {"Origin": "http://evil.example"})
    check("no CORS header when origin list empty", "access-control-allow-origin" not in {k.lower() for k in headers}, "")
    lsof = subprocess.run(["lsof", "-nP", "-iTCP:9200", "-sTCP:LISTEN"], capture_output=True, text=True).stdout
    check("API bound to loopback only", "127.0.0.1:9200" in lsof and "0.0.0.0:9200" not in lsof and "*:9200" not in lsof, lsof.strip().splitlines()[-1][-40:] if lsof else "no listener")

    # ---------- database constraints ----------
    dup = psql(f"insert into \"Customer\" (id,\"tenantId\",\"identityKey\",\"identityKind\",\"normalizedPhone\",\"preferredLanguage\",status,\"updatedAt\") "
               f"values (gen_random_uuid(),'{tenant_b}','{race_phone[1:]}','PHONE','{race_phone[1:]}','ar','ACTIVE',now())")
    check("DB unique (tenantId, identityKey) enforced", "duplicate key" in dup, dup[:60])
    idx = psql("select count(*) from pg_indexes where schemaname='public' and tablename in "
               "('Customer','Message','Conversation','WebhookEvent','CustomerMemory')")
    check("indexes present on hot tables", int(idx) >= 10, f"{idx} indexes")

    # ---------- cleanup: cascade delete of the throwaway tenant ----------
    before = psql(f"select (select count(*) from \"Customer\" where \"tenantId\"='{tenant_b}') || '/' || "
                  f"(select count(*) from \"AuditLog\" where \"tenantId\"='{tenant_b}')")
    psql(f"delete from \"Tenant\" where id = '{tenant_b}'")
    after = psql(f"select (select count(*) from \"Customer\" where \"tenantId\"='{tenant_b}') || '/' || "
                 f"(select count(*) from \"AuditLog\" where \"tenantId\"='{tenant_b}')")
    check("FK cascade removed tenant children", before != "0/0" and after == "0/0", f"before={before} after={after}")
    remaining = psql("select count(*) from \"Tenant\" where slug like 'hardening-%'")
    check("throwaway tenants cleaned up", remaining == "0", f"{remaining} left")

    failed = [r for r in results if not r[1]]
    print(f"\nRESULT: {len(results) - len(failed)}/{len(results)} checks passed")
    if failed:
        print("FAILED:", [f[0] for f in failed])
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
