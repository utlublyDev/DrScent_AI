#!/usr/bin/env bash
# Two real-data questions through the full WhatsApp path (dry run: send=false).
set -uo pipefail
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a
S=session_01mavjsaqakqpg0sfbthhxe4vf
psql_run() { docker exec -e PGPASSWORD="$PG_PASSWORD" drscent-postgres psql -U "$PG_USER" -d "$PG_DB" -tA -c "$1"; }
TENANT=$(curl -s -m 5 http://127.0.0.1:9200/api/v1/tenants -H "x-admin-key: $ADMIN_API_KEY" | python3 -c 'import sys,json;print(json.load(sys.stdin)[0]["id"])')
H=(-H "x-admin-key: $ADMIN_API_KEY" -H "x-tenant-id: $TENANT" -H 'Content-Type: application/json')

CV=$(psql_run "select cv.id from \"Conversation\" cv join \"Customer\" cu on cu.id=cv.\"customerId\" where cu.\"identityKey\"='971525735310' order by cv.\"lastMessageAt\" desc nulls last limit 1;" | cut -d' ' -f1)
echo "conversation: $CV | status: $(psql_run "select status from \"Conversation\" where id='$CV';")"

ask() { # text
  echo
  echo "### customer asks: $1"
  python3 "$HOME/.hermes/skills/software-development/whatsapp-ai-service-platform/scripts/signed_webhook_probe.py" \
    --url "http://127.0.0.1:9200/api/v1/webhooks/waha" --secret "$WAHA_WEBHOOK_SECRET" \
    --session "$S" --from 16347299840037@lid --text "$1" >/dev/null 2>&1
  sleep 9
  curl -s -m 60 -X POST "http://127.0.0.1:9200/api/v1/conversations/$CV/agent?send=false" "${H[@]}" -o /tmp/ans.json
  python3 - <<'PY'
import json
d = json.load(open('/tmp/ans.json'))
print("  decision:", d.get("decision"), "| intent:", d.get("intent"), "| conf:", round(d.get("confidence") or 0, 2), "| latency:", d.get("latencyMs"), "ms")
print("  reply:", (d.get("reply") or "").replace("\n", " ")[:220])
print("  escalation:", d.get("escalationReason"))
PY
  psql_run "update \"Conversation\" set status='AI_ACTIVE' where id='$CV';" >/dev/null
}

ask "عندكم عطر عود؟ كم سعره"
ask "وين طلبي؟ متى يوصل"
ask "عندكم عطر اسمه شيء غير موجود ابدا"
