#!/usr/bin/env bash
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a
S=session_01mavjsaqakqpg0sfbthhxe4vf
B=http://127.0.0.1:3010
H1="X-Api-Key: $WAHA_API_KEY"
H2="Content-Type: application/json"

echo "=== readiness: can this session mark a REAL chat as read? (self-chat) ==="
curl -s -m 8 -X POST "$B/api/sendSeen" -H "$H1" -H "$H2" \
  -d "{\"session\":\"$S\",\"chatId\":\"971566609086@c.us\"}" -w '\n[http %{http_code}]\n'

echo "=== presence heartbeat advancing? (poll twice, 50s apart) ==="
TENANT=$(curl -s -m 5 http://127.0.0.1:9200/api/v1/tenants -H "x-admin-key: $ADMIN_API_KEY" | python3 -c 'import sys,json;print(json.load(sys.stdin)[0]["id"])')
for i in 1 2; do
  curl -s -m 8 http://127.0.0.1:9200/api/v1/whatsapp/presence -H "x-admin-key: $ADMIN_API_KEY" -H "x-tenant-id: $TENANT" \
    | python3 -c 'import sys,json;d=json.load(sys.stdin);print("  pulse:",d["lastPulseAt"],"| engine:",d["engine"],"| typing:",d["typingSupported"],"| online:",d["onlineSessions"],"| err:",d["lastError"])'
  [ "$i" = 1 ] && sleep 50
done

echo "=== WAHA's own view ==="
curl -s -m 6 "$B/api/sessions" -H "$H1" | python3 -c 'import sys,json;print([(s["name"],s["status"],s.get("presence")) for s in json.load(sys.stdin)])'
