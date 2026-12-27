#!/usr/bin/env bash
# One LIVE run: the customer's product question flows through webhook -> worker -> tools ->
# agent -> WhatsApp, with typing. No manual agent call - this is the production path.
set -uo pipefail
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a
S=session_01mavjsaqakqpg0sfbthhxe4vf
psql_run() { docker exec -e PGPASSWORD="$PG_PASSWORD" drscent-postgres psql -U "$PG_USER" -d "$PG_DB" -tA -F' | ' -c "$1"; }
CV=$(psql_run "select cv.id from \"Conversation\" cv join \"Customer\" cu on cu.id=cv.\"customerId\" where cu.\"identityKey\"='971525735310' order by cv.\"lastMessageAt\" desc nulls last limit 1;" | cut -d' ' -f1)
psql_run "update \"Conversation\" set status='AI_ACTIVE' where id='$CV';" >/dev/null

echo "### live inbound: عندكم عطر عود كم سعره؟"
python3 "$HOME/.hermes/skills/software-development/whatsapp-ai-service-platform/scripts/signed_webhook_probe.py" \
  --url "http://127.0.0.1:9200/api/v1/webhooks/waha" --secret "$WAHA_WEBHOOK_SECRET" \
  --session "$S" --from 16347299840037@lid --text "عندكم عطر عود كم سعره؟" 2>&1 | tail -2

echo "--- waiting for the automatic reply ---"
sleep 14
psql_run "select to_char(m.\"createdAt\",'HH24:MI:SS'), m.direction, m.\"senderType\", m.status, left(coalesce(m.body,''),70) from \"Message\" m where m.\"conversationId\"='$CV' order by m.\"createdAt\" desc limit 3;"
echo "--- decision journalled ---"
psql_run "select metadata->>'decision', metadata->>'intent', metadata->>'latencyMs', metadata->>'sent', metadata->>'calls' from \"AuditLog\" where action='agent.decision' order by \"createdAt\" desc limit 1;"
