#!/usr/bin/env bash
set -uo pipefail
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a
psql_run() { docker exec -e PGPASSWORD="$PG_PASSWORD" drscent-postgres psql -U "$PG_USER" -d "$PG_DB" -tA -F' | ' -c "$1"; }

echo "=== webhook events received in the last 30 min (is WAHA reaching us?) ==="
psql_run "select to_char(\"receivedAt\",'HH24:MI:SS'), status, left(\"dedupeKey\",42), coalesce(left(error,60),'') from \"WebhookEvent\" where \"receivedAt\" > now() - interval '30 minutes' order by \"receivedAt\" desc limit 12;"

echo
echo "=== messages stored in the last 30 min ==="
psql_run "select to_char(m.\"createdAt\",'HH24:MI:SS'), m.direction, m.\"senderType\", left(coalesce(m.body,''),40) from \"Message\" m where m.\"createdAt\" > now() - interval '30 minutes' order by m.\"createdAt\" desc limit 10;"

echo
echo "=== every conversation + status + owner customer ==="
psql_run "select cu.\"identityKey\", cu.status, cv.status, to_char(cv.\"lastMessageAt\",'HH24:MI:SS') from \"Conversation\" cv join \"Customer\" cu on cu.id=cv.\"customerId\" order by cv.\"lastMessageAt\" desc nulls last limit 8;"

echo
echo "=== WAHA webhook config now ==="
curl -s -m 8 "http://127.0.0.1:3010/api/sessions" -H "X-Api-Key: $WAHA_API_KEY" -o /tmp/s4.json
python3 - <<'PY'
import json
d=json.load(open('/tmp/s4.json'))
for s in d:
    print("status:", s.get("status"))
    for w in (s.get("config") or {}).get("webhooks", []):
        print("  url:", w.get("url"), "| events:", w.get("events"), "| hmac set:", bool(w.get("hmac")))
PY

echo
echo "=== WAHA webhook delivery errors (last 15 min) ==="
docker logs --since 15m waha 2>&1 | grep -iE 'webhook|host.docker|ECONNREFUSED|EHOSTUNREACH' | tail -6
