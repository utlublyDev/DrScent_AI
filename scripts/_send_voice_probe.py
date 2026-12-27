#!/usr/bin/env python3
"""Posts a signed WAHA webhook for a VOICE NOTE that really exists on disk, so the whole
media pipeline runs for real: download -> whisper -> agent -> TTS -> sendVoice."""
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
SESSION = "session_01mavjsaqakqpg0sfbthhxe4vf"
LID = "16347299840037@lid"
MEDIA = f"http://localhost:3010/api/files/{SESSION}/3AD0C8A6AB0ED71AD65D.oga"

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
    headers={"content-type": "application/json", "X-Webhook-Hmac": sig, "X-Webhook-Hmac-Algorithm": "sha512"},
)
with urllib.request.urlopen(req, timeout=30) as r:
    print("webhook ->", r.status, r.read().decode()[:160])
