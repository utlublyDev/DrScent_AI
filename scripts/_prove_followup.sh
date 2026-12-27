#!/usr/bin/env bash
# Final proof of the status-gate fix: a follow-up message in a thread that is already
# WAITING_FOR_CUSTOMER (the normal "AI spoke last" state) must now be answered without
# any manual resume.
set -uo pipefail
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a
S=session_01mavjsaqakqpg0sfbthhxe4vf
psql_run() { docker exec -e PGPASSWORD="$PG_PASSWORD" drscent-postgres psql -U "$PG_USER" -d "$PG_DB" -tA -F' | ' -c "$1"; }
TENANT=$(curl -s -m 5 http://127.0.0.1:9200/api/v1/tenants -H "x-admin-key: $ADMIN_API_KEY" | python3 -c 'import sys,json;print(json.load(sys.stdin)[0]["id"])')

CV=$(psql_run "select cv.id from \"Conversation\" cv join \"Customer\" cu on cu.id=cv.\"customerId\" where cu.\"identityKey\"='971525735310' order by cv.\"lastMessageAt\" desc nulls last limit 1;" | cut -d' ' -f1)
echo "conversation: $CV  status now: $(psql_run "select status from \"Conversation\" where id='$CV';")"

echo "--- put it back to a normal AI thread (simulating the state after an answer) ---"
curl -s -m 15 -X POST "http://127.0.0.1:9200/api/v1/conversations/$CV/resume?force=true" \
  -H "x-admin-key: $ADMIN_API_KEY" -H "x-tenant-id: $TENANT" -w ' [resume %{http_code}]\n' | head -c 120
echo
psql_run "update \"Conversation\" set status='WAITING_FOR_CUSTOMER' where id='$CV';" >/dev/null
echo "status before the test message: $(psql_run "select status from \"Conversation\" where id='$CV';")"

echo "--- signed inbound from the same LID ---"
python3 "$HOME/.hermes/skills/software-development/whatsapp-ai-service-platform/scripts/signed_webhook_probe.py" \
  --url "http://127.0.0.1:9200/api/v1/webhooks/waha" --secret "$WAHA_WEBHOOK_SECRET" \
  --session "$S" --from 16347299840037@lid --text "مرحبا" 2>&1 | tail -2

echo "--- waiting ---"
sleep 16
psql_run "select to_char(m.\"createdAt\",'HH24:MI:SS'), m.direction, m.\"senderType\", left(coalesce(m.body,''),34) from \"Message\" m where m.\"conversationId\"='$CV' order by m.\"createdAt\" desc limit 4;"
echo "status after: $(psql_run "select status from \"Conversation\" where id='$CV';")"
