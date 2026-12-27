#!/usr/bin/env bash
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a
S=session_01mavjsaqakqpg0sfbthhxe4vf
B=http://127.0.0.1:3010
H1="X-Api-Key: $WAHA_API_KEY"
H2="Content-Type: application/json"

seen() { # chatId
  echo "--- sendSeen -> $1"
  curl -s -m 10 -X POST "$B/api/sendSeen" -H "$H1" -H "$H2" \
    -d "{\"session\":\"$S\",\"chatId\":\"$1\"}" -w '\n[http %{http_code}]\n' | head -c 300
  echo
}

seen "971525735310@c.us"
seen "16347299840037@lid"

echo "=== does WAHA resolve the OTHER real chat (business self, lid) ==="
seen "106168152240375@lid"

echo "=== check-exists for a plain test number (no WhatsApp account) ==="
curl -s -m 10 "$B/api/contacts/check-exists?phone=97157799791&session=$S" -H "$H1" -w '\n[http %{http_code}]\n'
