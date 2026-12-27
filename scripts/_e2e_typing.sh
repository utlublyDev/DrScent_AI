#!/usr/bin/env bash
# End-to-end proof: a real signed inbound message from the business's own number.
# The worker should: mark it read -> send "typing" -> run the agent -> send the reply.
set -uo pipefail
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a

S=session_01mavjsaqakqpg0sfbthhxe4vf
FROM=971566609086@c.us
MARK=$(date +%s)

echo "=== posting signed inbound from $FROM ==="
python3 "$HOME/.hermes/skills/software-development/whatsapp-ai-service-platform/scripts/signed_webhook_probe.py" \
  --url "http://127.0.0.1:9200/api/v1/webhooks/waha" \
  --secret "$WAHA_WEBHOOK_SECRET" \
  --session "$S" \
  --from "$FROM" \
  --text "مرحبا، هذا اختبار — كيف حالكم؟"

echo
echo "=== waiting for the worker to answer ==="
sleep 12

echo "=== platform: newest messages in the self conversation ==="
docker exec -e PGPASSWORD="$PG_PASSWORD" drscent-postgres psql -U "$PG_USER" -d "$PG_DB" -tA -F' | ' -c "
select to_char(m.\"createdAt\",'HH24:MI:SS'), m.\"senderType\", m.status, left(coalesce(m.body,''),60)
from \"Message\" m
join \"Conversation\" c on c.id = m.\"conversationId\"
join \"Customer\" cu on cu.id = c.\"customerId\"
where cu.\"identityKey\" = '971566609086'
order by m.\"createdAt\" desc limit 4;"

echo
echo "=== WAHA: was a presence(typing) packet actually sent? ==="
docker logs --since 3m waha 2>&1 | grep -o '"url":"/api/[^"]*presence"' | sort | uniq -c
docker logs --since 3m waha 2>&1 | grep -E 'presence' | grep -oE '"statusCode":[0-9]+' | sort | uniq -c

echo
echo "=== platform log: typing / auto-reply for this run ==="
