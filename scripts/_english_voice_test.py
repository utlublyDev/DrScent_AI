#!/usr/bin/env python3
"""English VOICE test, done the way WAHA expects.

1. the English question is pushed into the chat through WAHA (so it lands in WAHA's own file
   store - the API only downloads media it can reach through the provider's API key),
2. a signed inbound webhook then says "the customer sent this voice note",
3. the reply the bot sends is fetched back and measured.
"""
import hashlib
import hmac
import json
import os
import pathlib
import secrets
import subprocess
import sys
import time
import urllib.request

ROOT = pathlib.Path(os.path.expanduser("~/DrScent_AI"))
WORK = pathlib.Path("/tmp/en-voice-test")
WAHA = "http://127.0.0.1:3010"
SESSION = "session_01mavjsaqakqpg0sfbthhxe4vf"
CHAT = "971525735310@c.us"
LID = "16347299840037@lid"
TEXT = sys.argv[1] if len(sys.argv) > 1 else (
    "Hi, do you have the Oudy fabric spray in stock, and how much does it cost?")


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
WORK.mkdir(parents=True, exist_ok=True)
mp3, ogg = WORK / "q.mp3", WORK / "q.ogg"
subprocess.run(["/usr/bin/python3", "-m", "edge_tts", "--voice", "en-US-AvaMultilingualNeural",
                "--text", TEXT, "--write-media", str(mp3)], check=True, timeout=60)
subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(mp3), "-c:a", "libopus", "-b:a", "32k",
                "-ar", "48000", "-ac", "1", str(ogg)], check=True)


def waha(path, body=None):
    req = urllib.request.Request(
        WAHA + path,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"X-Api-Key": E["WAHA_API_KEY"], "content-type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r)


# 1. park the audio inside WAHA's file store by sending it to the chat
import base64
payload = {
    "chatId": CHAT,
    "session": SESSION,
    "file": {"mimetype": "audio/ogg; codecs=opus", "filename": "q.ogg",
             "data": base64.b64encode(ogg.read_bytes()).decode()},
    "convert": False,
}
sent = waha("/api/sendVoice", payload)
file_id = (sent.get("key") or {}).get("id") or sent.get("id")
if not file_id:
    print("sendVoice response had no id:", json.dumps(sent)[:300])
    raise SystemExit(1)
print(f"parked audio as WAHA file {file_id} :: {TEXT}")

# WAHA stores the media a moment after the send returns; wait until it is really fetchable,
# otherwise the API's download races it and gets a 404.
media_url = f"{WAHA}/api/files/{SESSION}/{file_id}.oga"
for _ in range(20):
    try:
        probe = urllib.request.Request(media_url, headers={"X-Api-Key": E["WAHA_API_KEY"]})
        with urllib.request.urlopen(probe, timeout=10) as r:
            if r.status == 200:
                print(f"media ready ({len(r.read())} B) at {media_url}")
                break
    except Exception:  # noqa: BLE001
        pass
    time.sleep(1)

# 2. signed webhook: this is an inbound voice note from the customer
event = {
    "id": f"evt_en_{secrets.token_hex(10)}",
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
        "media": {"url": f"{WAHA}/api/files/{SESSION}/{file_id}.oga",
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
