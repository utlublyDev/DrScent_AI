#!/usr/bin/env python3
"""Send the already-rendered Gemini voice sample as a real WhatsApp voice note via WAHA.

The clip lives on the host; WAHA runs in Docker, so it is served over a throwaway
HTTP server reachable as host.docker.internal (the same path its webhooks already use).
"""
import functools
import json
import os
import sys
import threading
import urllib.request
from http.server import HTTPServer, SimpleHTTPRequestHandler

ROOT = os.path.expanduser("~/DrScent_AI")
VOICE_DIR = os.path.expanduser("~/Downloads/drscent-voices-gemini")
PORT = 8799
CHAT = "971525735310@c.us"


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
CLIP = sys.argv[1] if len(sys.argv) > 1 else "ar-aoede.ogg"
CLIP_DIR = os.path.dirname(os.path.abspath(CLIP)) or VOICE_DIR
CLIP_NAME = os.path.basename(CLIP)
handler = functools.partial(SimpleHTTPRequestHandler, directory=CLIP_DIR)
srv = HTTPServer(("0.0.0.0", PORT), handler)
srv.RequestHandlerClass.log_message = lambda *a, **k: None
threading.Thread(target=srv.serve_forever, daemon=True).start()

body = json.dumps({
    "chatId": CHAT,
    "session": "session_01mavjsaqakqpg0sfbthhxe4vf",
    "file": {
        "url": f"http://host.docker.internal:{PORT}/{CLIP_NAME}",
        "mimetype": "audio/ogg; codecs=opus",
        "filename": CLIP_NAME,
    },
    "convert": False,
}).encode()

req = urllib.request.Request(
    "http://127.0.0.1:3010/api/sendVoice",
    data=body,
    headers={"X-Api-Key": E["WAHA_API_KEY"], "content-type": "application/json"},
)
try:
    with urllib.request.urlopen(req, timeout=60) as r:
        print("sendVoice ->", r.status, r.read().decode()[:300])
except Exception as e:  # noqa: BLE001
    detail = getattr(e, "read", lambda: b"")()[:300]
    print("sendVoice FAILED:", e, detail)
