#!/usr/bin/env bash
set -uo pipefail
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a
S=session_01mavjsaqakqpg0sfbthhxe4vf
TENANT=$(curl -s -m 5 http://127.0.0.1:9200/api/v1/tenants -H "x-admin-key: $ADMIN_API_KEY" | python3 -c 'import sys,json;print(json.load(sys.stdin)[0]["id"])')
psql_run() { docker exec -e PGPASSWORD="$PG_PASSWORD" drscent-postgres psql -U "$PG_USER" -d "$PG_DB" -tA -c "$1"; }

CONV=$(psql_run "select c.id from \"Conversation\" c join \"Customer\" cu on cu.id=c.\"customerId\" where cu.\"identityKey\"='971566609086' order by c.\"createdAt\" desc limit 1;")
echo "conversation: $CONV  status: $(psql_run "select status from \"Conversation\" where id='$CONV';")"

echo "--- resume (hand back to AI) ---"
curl -s -m 15 -X POST "http://127.0.0.1:9200/api/v1/conversations/$CONV/resume?force=true" \
  -H "x-admin-key: $ADMIN_API_KEY" -H "x-tenant-id: $TENANT" -w '\n[%{http_code}]\n' | head -c 200
echo
echo "status now: $(psql_run "select status from \"Conversation\" where id='$CONV';")"

echo "--- posting a fresh signed inbound ---"
python3 "$HOME/.hermes/skills/software-development/whatsapp-ai-service-platform/scripts/signed_webhook_probe.py" \
  --url "http://127.0.0.1:9200/api/v1/webhooks/waha" --secret "$WAHA_WEBHOOK_SECRET" \
  --session "$S" --from 971566609086@c.us --text "السلام عليكم" 2>&1 | tail -3

echo "--- waiting for the agent ---"
sleep 14

echo "--- newest messages ---"
psql_run "select to_char(m.\"createdAt\",'HH24:MI:SS'), m.\"senderType\", m.status, left(coalesce(m.body,''),50) from \"Message\" m join \"Conversation\" c on c.id=m.\"conversationId\" join \"Customer\" cu on cu.id=c.\"customerId\" where cu.\"identityKey\"='971566609086' order by m.\"createdAt\" desc limit 4;"

echo "--- presence requests in the last 2 minutes (typing should be among them) ---"
docker logs --since 2m waha 2>&1 | grep -c '"/api/session_01mavjsaqakqpg0sfbthhxe4vf/presence"'
docker logs --since 2m waha 2>&1 | grep -A2 '"/api/session_01mavjsaqakqpg0sfbthhxe4vf/presence"' | grep -oE '"statusCode":[0-9]+' | sort | uniq -c
