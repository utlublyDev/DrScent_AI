#!/usr/bin/env python3
"""End-to-end voice check: WAHA session state -> signed voice-note webhook -> API log path."""
import hashlib
import hmac
import json
import os
import secrets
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
WAHA = "http://127.0.0.1:3010"
SESSION = "session_01mavjsaqakqpg0sfbthhxe4vf"
LID = "16347299840037@lid"
MEDIA = f"{WAHA}/api/files/{SESSION}/3AD0C8A6AB0ED71AD65D.oga"


def api(path, headers=None):
    req = urllib.request.Request(WAHA + path, headers={"X-Api-Key": E["WAHA_API_KEY"], **(headers or {})})
    return json.load(urllib.request.urlopen(req, timeout=10))


try:
    sessions = api("/api/sessions")
    for s in sessions:
        print(f"session {s.get('name')} -> {s.get('status')}")
except Exception as e:  # noqa: BLE001
    print("waha unreachable:", e)

event = {
    "id": f"evt_voice_{secrets.token_hex(10)}",
    "timestamp": int(time.time() * 1000),
    "event": "message",
    "session": SESSION,
    "me": {"id": "971566609086@c.us", "pushName": "dr-scent"},
    "payload": {
        "id": f"false_{LID.split('@')[0]}_{secrets.token_hex(6)}",
        "timestamp": int(time.time()),
        "from": LID,
        "to": "971566609086@c.us",
        "fromMe": False,
        "hasMedia": True,
        "type": "audio",
        "body": None,
        "media": {"url": MEDIA, "mimetype": "audio/ogg; codecs=opus", "filename": None},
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
    print("webhook ->", r.status, r.read().decode()[:200])
