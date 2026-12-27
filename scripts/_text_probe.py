#!/usr/bin/env python3
"""Signed TEXT webhook, so the agent has to answer -> proves AI_ACTIVE works again."""
import hashlib
import hmac
import json
import os
import secrets
import sys
import time
import urllib.request

ROOT = os.path.expanduser("~/DrScent_AI")


def env():
    out = {}
    for line in open(os.path.join(ROOT, ".env")):
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        out[k.strip()] = v.split(" #")[0].strip()
    return out


E = env()
LID = "16347299840037@lid"
TEXT = sys.argv[1] if len(sys.argv) > 1 else "مرحبا، عندكم عطر عودي؟"

event = {
    "id": f"evt_text_{secrets.token_hex(10)}",
    "timestamp": int(time.time() * 1000),
    "event": "message",
    "session": "session_01mavjsaqakqpg0sfbthhxe4vf",
    "me": {"id": "971566609086@c.us", "pushName": "dr-scent"},
    "payload": {
        "id": f"false_{LID.split('@')[0]}_{secrets.token_hex(6)}",
        "timestamp": int(time.time()),
        "from": LID,
        "to": "971566609086@c.us",
        "fromMe": False,
        "hasMedia": False,
        "type": "chat",
        "body": TEXT,
    },
    "environment": {"tier": "CORE"},
}

raw = json.dumps(event).encode()
sig = hmac.new(E["WAHA_WEBHOOK_SECRET"].encode(), raw, hashlib.sha512).hexdigest()
req = urllib.request.Request(
    "http://127.0.0.1:9200/api/v1/webhooks/waha",
    data=raw,
    method="POST",
    headers={
        "content-type": "application/json",
        "X-Webhook-Hmac": sig,
        "X-Webhook-Hmac-Algorithm": "sha512",
    },
)
with urllib.request.urlopen(req, timeout=60) as r:
    print("webhook ->", r.status, r.read().decode()[:160])
