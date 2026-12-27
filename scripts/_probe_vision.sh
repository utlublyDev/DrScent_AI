#!/usr/bin/env bash
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a

IMG=$(python3 - <<'PY'
import base64, zlib, struct, math
W = H = 128
rows = bytearray()
for y in range(H):
    rows.append(0)
    for x in range(W):
        inside = (x-64)**2 + (y-64)**2 <= 40**2
        rows += bytes((220, 30, 30) if inside else (245, 245, 245))
def chunk(t, d):
    c = t + d
    return struct.pack('>I', len(d)) + c + struct.pack('>I', zlib.crc32(c) & 0xffffffff)
png = (b'\x89PNG\r\n\x1a\n'
       + chunk(b'IHDR', struct.pack('>IIBBBBB', W, H, 8, 2, 0, 0, 0))
       + chunk(b'IDAT', zlib.compress(bytes(rows)))
       + chunk(b'IEND', b''))
print(base64.b64encode(png).decode())
PY
)

echo "image bytes(base64): ${#IMG}"
curl -s -m 90 "https://ollama.com/v1/chat/completions" \
  -H "Authorization: Bearer $OLLAMA_API_KEY" -H 'Content-Type: application/json' \
  -d "{\"model\":\"$LLM_MODEL\",\"max_tokens\":40,\"reasoning_effort\":\"none\",\"messages\":[{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"What colour is the shape in the centre? One word.\"},{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,$IMG\"}}]}]}" \
  -o /tmp/v2.json -w 'vision2 -> %{http_code}\n'
python3 - <<'PY'
import json
d = json.load(open('/tmp/v2.json'))
m = (d.get('choices') or [{}])[0].get('message', {})
print('  content:', repr((m.get('content') or '')[:120]))
print('  finish :', (d.get('choices') or [{}])[0].get('finish_reason'))
print('  usage  :', d.get('usage'))
if d.get('error'): print('  error  :', str(d['error'])[:160])
PY
