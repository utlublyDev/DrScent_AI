#!/usr/bin/env bash
set -uo pipefail
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a
S=session_01mavjsaqakqpg0sfbthhxe4vf
B=http://127.0.0.1:3010

echo "=== 1. can WAHA send a VOICE note? (endpoint probe, no chat impact) ==="
curl -s -m 8 -o /tmp/voice_probe.json -w 'sendVoice -> %{http_code}\n' -X POST "$B/api/sendVoice" \
  -H "X-Api-Key: $WAHA_API_KEY" -H 'Content-Type: application/json' -d '{}'
head -c 220 /tmp/voice_probe.json; echo

echo
echo "=== 2. can WAHA hand us the media file for an inbound audio/image? ==="
curl -s -m 8 -o /dev/null -w 'GET /api/files/... -> %{http_code}\n' \
  "$B/api/files/$S/3AD0C8A6AB0ED71AD65D.oga" -H "X-Api-Key: $WAHA_API_KEY"

echo
echo "=== 3. does the current model accept images? (vision capability probe) ==="
IMG=$(python3 -c "
import base64,zlib,struct
def png(w=8,h=8):
    raw=b''.join(b'\x00'+bytes([200,30,30])*w for _ in range(h))
    def chunk(t,d):
        c=t+d; return struct.pack('>I',len(d))+c+struct.pack('>I',zlib.crc32(c)&0xffffffff)
    return (b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',struct.pack('>IIBBBBB',w,h,8,2,0,0,0))
            +chunk(b'IDAT',zlib.compress(raw))+chunk(b'IEND',b''))
print(base64.b64encode(png()).decode())
")
curl -s -m 60 "https://ollama.com/v1/chat/completions" -H "Authorization: Bearer $OLLAMA_API_KEY" -H 'Content-Type: application/json' \
  -d "{\"model\":\"$LLM_MODEL\",\"max_tokens\":20,\"messages\":[{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"what colour is this\"},{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,$IMG\"}}]}]}" \
  -o /tmp/vision.json -w 'vision -> %{http_code}\n'
python3 -c "
import json
try:
    d=json.load(open('/tmp/vision.json'))
    print('  answer:', (d.get('choices') or [{}])[0].get('message',{}).get('content','')[:120])
    print('  error :', (d.get('error') or {}).get('message','')[:160])
except Exception as e: print('  raw:', open('/tmp/vision.json').read()[:200])
"

echo
echo "=== 4. ffmpeg codecs we need (opus encode for voice notes) ==="
ffmpeg -hide_banner -encoders 2>/dev/null | grep -E 'libopus|aac' | head -3
