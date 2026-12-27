#!/usr/bin/env python3
"""Dry-run the agent 4x on recent real conversations and report latency + tokens.

Dry run never touches WhatsApp (send=false): it only computes the decision.
"""
import json
import os
import subprocess
import time
import urllib.request

ROOT = os.path.expanduser("~/DrScent_AI")


def env():
    out = {}
    with open(os.path.join(ROOT, ".env")) as fh:
        for line in fh:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            out[k.strip()] = v.split(" #")[0].strip().strip('"')
    return out


E = env()
BASE = "http://127.0.0.1:9200"


def get(path, tenant=None):
    req = urllib.request.Request(BASE + path, headers={"x-admin-key": E["ADMIN_API_KEY"], **({"x-tenant-id": tenant} if tenant else {})})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)


tenant = get("/api/v1/tenants")[0]["id"]

sql = """
select c.id
from "Conversation" c
join "Message" m on m."conversationId" = c.id
where c."tenantId" = '%s' and m."senderType" = 'CUSTOMER' and m.body is not null
group by c.id
order by max(m."createdAt") desc
limit 1;
""" % tenant
conv = subprocess.run(
    ["docker", "exec", "-e", f"PGPASSWORD={E['PG_PASSWORD']}", "drscent-postgres",
     "psql", "-U", E["PG_USER"], "-d", E["PG_DB"], "-tAc", sql],
    capture_output=True, text=True, check=True,
).stdout.strip()
print("conversation:", conv)
print()

rows = []
for i in range(4):
    t0 = time.time()
    req = urllib.request.Request(
        f"{BASE}/api/v1/conversations/{conv}/agent?send=false",
        method="POST",
        headers={"x-tenant-id": tenant, "content-type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=120) as r:
        body = json.load(r)
    wall = time.time() - t0
    rows.append(body)
    print(
        f"run {i + 1}: wall={wall:.2f}s agent latencyMs={body.get('latencyMs')} "
        f"decision={body.get('decision')}/{body.get('intent')} "
        f"calls={body.get('usage', {}).get('calls')} "
        f"ptok={body.get('usage', {}).get('promptTokens')} ctok={body.get('usage', {}).get('completionTokens')}"
    )

print()
lat = sorted(r.get("latencyMs", 0) for r in rows)
print(f"p50={lat[len(lat)//2]}ms min={lat[0]}ms max={lat[-1]}ms  (before: p50=1555ms p90=2554ms max=2889ms)")
print("models:", {r.get("model") for r in rows})
