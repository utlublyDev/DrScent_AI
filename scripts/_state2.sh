#!/usr/bin/env bash
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a
B=http://127.0.0.1:3010
S=session_01mavjsaqakqpg0sfbthhxe4vf

echo "=== waha sessions (status + presence) ==="
curl -s -m 10 "$B/api/sessions" -H "X-Api-Key: $WAHA_API_KEY" -o /tmp/sess.json
python3 - <<'PY'
import json
try:
    d = json.load(open('/tmp/sess.json'))
    print([(s.get("name"), s.get("status"), s.get("presence")) for s in d])
except Exception as e:
    print("could not read sessions:", e, open('/tmp/sess.json').read()[:200])
PY

echo "=== force an online presence and read it back ==="
curl -s -m 10 -o /dev/null -w 'set online -> %{http_code}\n' -X POST "$B/api/$S/presence" \
  -H "X-Api-Key: $WAHA_API_KEY" -H 'Content-Type: application/json' -d '{"presence":"online"}'
sleep 2
curl -s -m 10 "$B/api/sessions" -H "X-Api-Key: $WAHA_API_KEY" -o /tmp/sess2.json
python3 - <<'PY'
import json
d = json.load(open('/tmp/sess2.json'))
print("read back:", [(s.get("status"), s.get("presence")) for s in d])
PY

echo "=== docker pull progress (noweb image) ==="
/usr/local/bin/docker images 2>/dev/null | grep -i waha || echo "(no waha images listed yet)"
df -h /System/Volumes/Data | tail -1
