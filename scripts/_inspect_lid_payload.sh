#!/usr/bin/env bash
set -uo pipefail
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a

echo "=== raw webhook payload of the 14:36 message (identities only) ==="
docker exec -e PGPASSWORD="$PG_PASSWORD" drscent-postgres psql -U "$PG_USER" -d "$PG_DB" -tA \
  -c "select payload from \"WebhookEvent\" where \"dedupeKey\" = 'waha:evt_01mavyxdbb0nartrmqhxymq8tf';" > /tmp/wh.json
python3 - <<'PY'
import json
raw = open('/tmp/wh.json').read().strip()
d = json.loads(raw)
def walk(o, path=""):
    if isinstance(o, dict):
        for k, v in o.items():
            if isinstance(v, str) and ('@' in v or 'lid' in v.lower() or 'pn' in k.lower()):
                print(f"  {path}{k} = {v}")
            walk(v, f"{path}{k}.")
    elif isinstance(o, list):
        for i, v in enumerate(o[:2]):
            walk(v, f"{path}[{i}].")
print("envelope keys:", list(d.keys()))
print("payload keys:", list((d.get('payload') or {}).keys()))
walk(d)
PY

echo
echo "=== does WAHA's LID endpoint work on NOWEB? ==="
curl -s -m 8 "http://127.0.0.1:3010/api/session_01mavjsaqakqpg0sfbthhxe4vf/lids/16347299840037@lid" \
  -H "X-Api-Key: $WAHA_API_KEY" -w '\n[%{http_code}]\n' | head -c 300
