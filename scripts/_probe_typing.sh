#!/usr/bin/env bash
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a
S=session_01mavjsaqakqpg0sfbthhxe4vf
B=http://127.0.0.1:3010
CHAT=971566609086@c.us

try() { # label body
  echo "--- $1"
  curl -s -m 10 -X POST "$B/api/$S/presence" -H "X-Api-Key: $WAHA_API_KEY" -H 'Content-Type: application/json' \
    -d "$2" -w '\n[%{http_code}]\n' | head -c 300
  echo
}

try 'presence=typing' '{"chatId":"'"$CHAT"'","presence":"typing"}'
try 'presence=paused' '{"chatId":"'"$CHAT"'","presence":"paused"}'

echo '--- POST /api/startTyping'
curl -s -m 10 -X POST "$B/api/startTyping" -H "X-Api-Key: $WAHA_API_KEY" -H 'Content-Type: application/json' \
  -d '{"session":"'"$S"'","chatId":"'"$CHAT"'"}' -w '\n[%{http_code}]\n' | head -c 300
echo
echo '--- POST /api/stopTyping'
curl -s -m 10 -X POST "$B/api/stopTyping" -H "X-Api-Key: $WAHA_API_KEY" -H 'Content-Type: application/json' \
  -d '{"session":"'"$S"'","chatId":"'"$CHAT"'"}' -w '\n[%{http_code}]\n' | head -c 300
