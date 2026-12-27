#!/usr/bin/env bash
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a
S=session_01mavjsaqakqpg0sfbthhxe4vf
B=http://127.0.0.1:3010
H1="X-Api-Key: $WAHA_API_KEY"
H2="Content-Type: application/json"

probe() { # method path body
  echo "--- $1 $2  body=$3"
  curl -s -m 8 -X "$1" "$B$2" -H "$H1" -H "$H2" -d "$3" -w '\n[http %{http_code}]\n'
}

echo "=== global presence (no chatId) ==="
probe POST "/api/$S/presence" '{"presence":"online"}'

echo "=== chat presence composing ==="
probe POST "/api/$S/presence" '{"chatId":"971566609086@c.us","presence":"composing"}'

echo "=== chat presence online ==="
probe POST "/api/$S/presence" '{"chatId":"971566609086@c.us","presence":"online"}'

echo "=== put session presence ==="
probe PUT "/api/$S/presence" '{"presence":"online"}'

echo "=== stop typing ==="
probe POST "/api/$S/presence" '{"chatId":"971566609086@c.us","presence":"paused"}'

echo "=== session info presence after ==="
curl -s -m 6 "$B/api/sessions" -H "$H1" | python3 -c 'import sys,json; d=json.load(sys.stdin); print([(s["name"],s["status"],s.get("presence")) for s in d])'
