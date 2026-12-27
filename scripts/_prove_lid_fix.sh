#!/usr/bin/env bash
# Proof that the LID fix works: same @lid sender as the customer's real phone.
# Before the fix this parked the thread as an unverified stranger; it must now resolve
# to the verified customer and be answered automatically.
set -uo pipefail
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a
S=session_01mavjsaqakqpg0sfbthhxe4vf
psql_run() { docker exec -e PGPASSWORD="$PG_PASSWORD" drscent-postgres psql -U "$PG_USER" -d "$PG_DB" -tA -c "$1"; }

echo "=== posting signed inbound from 16347299840037@lid ==="
python3 "$HOME/.hermes/skills/software-development/whatsapp-ai-service-platform/scripts/signed_webhook_probe.py" \
  --url "http://127.0.0.1:9200/api/v1/webhooks/waha" --secret "$WAHA_WEBHOOK_SECRET" \
  --session "$S" --from 16347299840037@lid --text "وعندكم عطر عود؟" 2>&1 | tail -3

echo "=== waiting for the worker ==="
sleep 14

echo "=== newest messages for the verified customer ==="
psql_run "select to_char(m.\"createdAt\",'HH24:MI:SS'), m.direction, m.\"senderType\", coalesce(left(m.\"externalId\",34),'(null)'), left(coalesce(m.body,''),40) from \"Message\" m join \"Conversation\" c on c.id=m.\"conversationId\" join \"Customer\" cu on cu.id=c.\"customerId\" where cu.\"identityKey\"='971525735310' order by m.\"createdAt\" desc limit 5;"

echo "=== conversation status + customer status (must stay answerable) ==="
psql_run "select cu.status, cv.status from \"Conversation\" cv join \"Customer\" cu on cu.id=cv.\"customerId\" where cu.\"identityKey\"='971525735310' order by cv.\"lastMessageAt\" desc nulls last limit 1;"

echo "=== no stray lid: customer left? ==="
psql_run "select count(*) from \"Customer\" where \"identityKey\" like 'lid:16347299840037%';"
