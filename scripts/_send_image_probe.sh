#!/usr/bin/env bash
# Puts a real product-ish photo in WAHA's media folder and posts a signed IMAGE webhook,
# so image understanding runs through the same production path as a customer photo.
set -uo pipefail
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a
S=session_01mavjsaqakqpg0sfbthhxe4vf
DIR="$HOME/waha-stack/waha/media/$S"
mkdir -p "$DIR"
NAME="probe-shirt-$(date +%s).png"
python3 - "$DIR/$NAME" <<'PY'
import sys, zlib, struct
W, H = 240, 240
rows = bytearray()
for y in range(H):
    rows.append(0)
    for x in range(W):
        # a navy shirt with a white collar band, on a light background
        body = 60 <= x <= 180 and 70 <= y <= 200
        collar = 60 <= x <= 180 and 70 <= y <= 90
        if collar:   rows += bytes((245, 245, 245))
        elif body:   rows += bytes((20, 30, 60))
        else:        rows += bytes((235, 232, 228))
def chunk(t, d):
    c = t + d
    return struct.pack('>I', len(d)) + c + struct.pack('>I', zlib.crc32(c) & 0xffffffff)
png = (b'\x89PNG\r\n\x1a\n'
       + chunk(b'IHDR', struct.pack('>IIBBBBB', W, H, 8, 2, 0, 0, 0))
       + chunk(b'IDAT', zlib.compress(bytes(rows)))
       + chunk(b'IEND', b''))
open(sys.argv[1], 'wb').write(png)
print('image written:', sys.argv[1])
PY

MEDIA="http://localhost:3010/api/files/$S/$NAME"
python3 - "$MEDIA" <<'PY'
import hashlib, hmac, json, os, secrets, sys, time, urllib.request
ROOT = os.path.expanduser('~/DrScent_AI')
E = {}
for line in open(os.path.join(ROOT, '.env')):
    line = line.strip()
    if line and not line.startswith('#') and '=' in line:
        k, v = line.split('=', 1); E[k.strip()] = v.split(' #')[0].strip()
media = sys.argv[1]
event = {
    'id': f'evt_img_{secrets.token_hex(10)}',
    'timestamp': int(time.time() * 1000),
    'event': 'message', 'session': 'session_01mavjsaqakqpg0sfbthhxe4vf',
    'me': {'id': '971566609086@c.us', 'pushName': 'dr-scent'},
    'payload': {
        'id': f"false_16347299840037_{secrets.token_hex(6)}",
        'timestamp': int(time.time()), 'from': '16347299840037@lid',
        'to': '971566609086@c.us', 'fromMe': False, 'hasMedia': True,
        'type': 'image', 'body': None,
        'media': {'url': media, 'mimetype': 'image/png', 'filename': None},
    },
    'environment': {'tier': 'CORE'},
}
raw = json.dumps(event).encode()
sig = hmac.new(E['WAHA_WEBHOOK_SECRET'].encode(), raw, hashlib.sha512).hexdigest()
req = urllib.request.Request('http://127.0.0.1:9200/api/v1/webhooks/waha', data=raw, method='POST',
    headers={'content-type': 'application/json', 'X-Webhook-Hmac': sig, 'X-Webhook-Hmac-Algorithm': 'sha512'})
with urllib.request.urlopen(req, timeout=30) as r:
    print('webhook ->', r.status)
PY
