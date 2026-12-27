#!/usr/bin/env python3
"""Dry-run the agent on conversations that previously produced an `answer` decision
(the two-model path: classify + answer), to measure the real reply latency."""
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


def psql(sql):
    return subprocess.run(
        ["docker", "exec", "-e", f"PGPASSWORD={E['PG_PASSWORD']}", "drscent-postgres",
         "psql", "-U", E["PG_USER"], "-d", E["PG_DB"], "-tAc", sql],
        capture_output=True, text=True, check=True,
    ).stdout.strip()


tenant = json.load(urllib.request.urlopen(urllib.request.Request(
    BASE + "/api/v1/tenants", headers={"x-admin-key": E["ADMIN_API_KEY"]}), timeout=30))[0]["id"]

convs = [c for c in psql(f"""
select "resourceId" from (
  select distinct on ("resourceId") "resourceId", "createdAt"
  from "AuditLog" where action='agent.decision' and metadata->>'decision'='answer'
  order by "resourceId", "createdAt" desc
) t order by "createdAt" desc limit 3;
""").splitlines() if c]

convs = [c for c in convs if psql(f'select count(*) from "Conversation" where id = \'{c}\'') == "1"]
print("conversations:", convs)
if not convs:
    raise SystemExit("no answer-path conversation left (they were cleaned up)")

for cid in convs[:2]:
    last = psql(f"""select body from "Message" where "conversationId"='{cid}' and "senderType"='CUSTOMER'
                   and body is not null order by "createdAt" desc limit 1;""")
    print(f"\n--- {cid}\nlast customer msg: {last[:90]}")
    for i in range(3):
        t0 = time.time()
        req = urllib.request.Request(
            f"{BASE}/api/v1/conversations/{cid}/agent?send=false", method="POST",
            headers={"x-tenant-id": tenant, "content-type": "application/json"})
        body = json.load(urllib.request.urlopen(req, timeout=120))
        print(f"  run {i+1}: wall={time.time()-t0:.2f}s latencyMs={body.get('latencyMs')} "
              f"{body.get('decision')}/{body.get('intent')} calls={body['usage']['calls']} "
              f"ctok={body['usage']['completionTokens']} reply={(body.get('reply') or '')[:60]!r}")
