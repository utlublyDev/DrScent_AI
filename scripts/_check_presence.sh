#!/usr/bin/env bash
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a
TENANT=$(curl -s -m 5 http://127.0.0.1:9200/api/v1/tenants -H "x-admin-key: $ADMIN_API_KEY" | python3 -c 'import sys,json;print(json.load(sys.stdin)[0]["id"])')
echo "tenant=$TENANT"
echo '=== GET /api/v1/whatsapp/presence ==='
curl -s -m 10 "http://127.0.0.1:9200/api/v1/whatsapp/presence" -H "x-admin-key: $ADMIN_API_KEY" -H "x-tenant-id: $TENANT" | python3 -m json.tool
echo '=== WAHA side: presence field per session ==='
curl -s -m 6 http://127.0.0.1:3010/api/sessions -H "X-Api-Key: $WAHA_API_KEY" | python3 -c 'import sys,json; d=json.load(sys.stdin); print([(s["name"], s["status"], s.get("presence")) for s in d])'
echo '=== presence heartbeat log lines ==='
grep -c 'Presence' /tmp/drscent-api.log; grep 'Presence' /tmp/drscent-api.log | tail -3
