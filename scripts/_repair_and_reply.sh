#!/usr/bin/env bash
# Repair the LID split from the pre-fix run, then answer the message the customer is waiting on.
set -uo pipefail
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a
psql_run() { docker exec -e PGPASSWORD="$PG_PASSWORD" drscent-postgres psql -U "$PG_USER" -d "$PG_DB" -tA -c "$1"; }
TENANT=$(curl -s -m 5 http://127.0.0.1:9200/api/v1/tenants -H "x-admin-key: $ADMIN_API_KEY" | python3 -c 'import sys,json;print(json.load(sys.stdin)[0]["id"])')
H=(-H "x-admin-key: $ADMIN_API_KEY" -H "x-tenant-id: $TENANT" -H 'Content-Type: application/json')

echo "=== customers involved ==="
psql_run "select id, \"identityKey\", \"identityKind\", status, coalesce(\"waIdentity\",'-') from \"Customer\" where \"identityKey\" in ('971525735310','lid:16347299840037');"

TARGET=$(psql_run "select id from \"Customer\" where \"identityKey\"='971525735310';")
SOURCE=$(psql_run "select id from \"Customer\" where \"identityKey\"='lid:16347299840037';")
echo "target(verified)=$TARGET  source(lid)=$SOURCE"

if [ -n "$SOURCE" ] && [ "$SOURCE" != "$TARGET" ]; then
  echo "=== merge the duplicate LID customer into the verified one ==="
  curl -s -m 20 -X POST "http://127.0.0.1:9200/api/v1/customers/$TARGET/merge" "${H[@]}" \
    -d "{\"sourceCustomerId\":\"$SOURCE\",\"reason\":\"LID of the same phone, split before LID resolution was fixed\"}" \
    -w '\n[merge %{http_code}]\n' | head -c 400
  echo
fi

echo "=== conversations of the verified customer after merge ==="
psql_run "select cv.id, cv.status, to_char(cv.\"lastMessageAt\",'HH24:MI:SS') from \"Conversation\" cv join \"Customer\" cu on cu.id=cv.\"customerId\" where cu.\"identityKey\"='971525735310' order by cv.\"lastMessageAt\" desc nulls last;"

echo "=== resume every parked conversation of this customer ==="
for CV in $(psql_run "select cv.id from \"Conversation\" cv join \"Customer\" cu on cu.id=cv.\"customerId\" where cu.\"identityKey\"='971525735310' and cv.status in ('WAITING_FOR_HUMAN','HUMAN_ACTIVE');"); do
  curl -s -m 15 -X POST "http://127.0.0.1:9200/api/v1/conversations/$CV/resume?force=true" "${H[@]}" -w " [%{http_code}]\n" | head -c 160
  echo
done

echo "=== answer the message they are waiting on (send=true) ==="
CV=$(psql_run "select cv.id from \"Conversation\" cv join \"Customer\" cu on cu.id=cv.\"customerId\" where cu.\"identityKey\"='971525735310' order by cv.\"lastMessageAt\" desc nulls last limit 1;")
echo "conversation: $CV"
curl -s -m 60 -X POST "http://127.0.0.1:9200/api/v1/conversations/$CV/agent?send=true" "${H[@]}" \
  -o /tmp/agent_out.json -w '[%{http_code}]\n'
python3 - <<'PY'
import json
try:
    d=json.load(open('/tmp/agent_out.json'))
    print("decision:", d.get("decision"), "| intent:", d.get("intent"), "| latency:", d.get("latencyMs"), "ms")
    print("reply:", (d.get("reply") or "")[:160])
    print("sentMessageId:", d.get("sentMessageId"), "| status:", d.get("conversationStatus"))
except Exception as e:
    print("raw:", open('/tmp/agent_out.json').read()[:300])
PY
