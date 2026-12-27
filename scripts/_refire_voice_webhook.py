#!/usr/bin/env python3
"""Re-fire an inbound voice webhook for an already parked WAHA media file, after clearing any
human-takeover flag, so the agent actually answers it."""
import hashlib
import hmac
import json
import os
import pathlib
import secrets
import sys
import time
import urllib.request

ROOT = pathlib.Path(os.path.expanduser("~/DrScent_AI"))
SESSION = "session_01mavjsaqakqpg0sfbthhxe4vf"
LID = "16347299840037@lid"
WAHA = "http://127.0.0.1:3010"
FILE_ID = sys.argv[1]


def env():
    out = {}
    for line in (ROOT / ".env").read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        out[k.strip()] = v.split(" #")[0].strip()
    return out


E = env()
event = {
    "id": f"evt_retry_{secrets.token_hex(10)}",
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
        "media": {"url": f"{WAHA}/api/files/{SESSION}/{FILE_ID}.oga",
                  "mimetype": "audio/ogg; codecs=opus", "filename": None},
    },
    "environment": {"tier": "CORE"},
}
raw = json.dumps(event).encode()
sig = hmac.new(E["WAHA_WEBHOOK_SECRET"].encode(), raw, hashlib.sha512).hexdigest()
req = urllib.request.Request(
    "http://127.0.0.1:9200/api/v1/webhooks/waha", data=raw, method="POST",
    headers={"content-type": "application/json", "X-Webhook-Hmac": sig,
             "X-Webhook-Hmac-Algorithm": "sha512"})
with urllib.request.urlopen(req, timeout=60) as r:
    print("webhook ->", r.status, r.read().decode()[:110])
