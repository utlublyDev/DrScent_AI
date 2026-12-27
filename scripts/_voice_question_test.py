#!/usr/bin/env python3
"""Ask the agent a spoken question in a given language and report what happened.

Usage: _voice_question_test.py "النص" [voice]
Parks the audio in WAHA, clears any human-takeover flag (our own send sets it), then fires the
signed inbound webhook as if the customer had spoken it.
"""
import base64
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
WAHA = "http://127.0.0.1:3010"
SESSION = "session_01mavjsaqakqpg0sfbthhxe4vf"
CHAT = "971525735310@c.us"
LID = "16347299840037@lid"
TEXT = sys.argv[1]
VOICE = sys.argv[2] if len(sys.argv) > 2 else "ar-AE-FatimaNeural"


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
work = pathlib.Path("/tmp/voice-q")
work.mkdir(exist_ok=True)
mp3, ogg = work / "q.mp3", work / "q.ogg"
subprocess.run(["/usr/bin/python3", "-m", "edge_tts", "--voice", VOICE, "--text", TEXT,
                "--write-media", str(mp3)], check=True, timeout=90)
subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(mp3), "-c:a", "libopus", "-b:a", "32k",
                "-ar", "48000", "-ac", "1", str(ogg)], check=True)


def waha(path, body=None):
    req = urllib.request.Request(
        WAHA + path,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"X-Api-Key": E["WAHA_API_KEY"], "content-type": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r)


sent = waha("/api/sendVoice", {
    "chatId": CHAT, "session": SESSION,
    "file": {"mimetype": "audio/ogg; codecs=opus", "filename": "q.ogg",
             "data": base64.b64encode(ogg.read_bytes()).decode()},
    "convert": False,
})
file_id = (sent.get("key") or {}).get("id")
if not file_id:
    print("sendVoice failed:", json.dumps(sent)[:200])
    raise SystemExit(1)

media_url = f"{WAHA}/api/files/{SESSION}/{file_id}.oga"
for _ in range(20):
    try:
        with urllib.request.urlopen(urllib.request.Request(
                media_url, headers={"X-Api-Key": E["WAHA_API_KEY"]}), timeout=10) as r:
            if r.status == 200:
                break
    except Exception:  # noqa: BLE001
        pass
    time.sleep(1)

# our own parked send comes back as fromMe and would mute the agent: settle, then clear it
time.sleep(5)
print(subprocess.run(["/usr/bin/python3", str(ROOT / "scripts/_reset_takeover.py")],
                     capture_output=True, text=True).stdout.strip().replace("\n", " | "))

event = {
    "id": f"evt_q_{secrets.token_hex(10)}",
    "timestamp": int(time.time() * 1000),
    "event": "message", "session": SESSION,
    "me": {"id": "971566609086@c.us", "pushName": "dr-scent"},
    "payload": {
        "id": f"false_{LID.split('@')[0]}_{secrets.token_hex(6)}",
        "timestamp": int(time.time()), "from": LID, "to": "971566609086@c.us",
        "fromMe": False, "hasMedia": True, "type": "audio", "body": None,
        "media": {"url": media_url, "mimetype": "audio/ogg; codecs=opus", "filename": None},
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
    print("asked:", TEXT)
    print("webhook ->", r.status)
