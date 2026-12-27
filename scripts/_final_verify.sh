#!/usr/bin/env bash
set -uo pipefail
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a
psql_run() { docker exec -e PGPASSWORD="$PG_PASSWORD" drscent-postgres psql -U "$PG_USER" -d "$PG_DB" -tA -F' | ' -c "$1"; }

echo "=== conversation status (must NOT be HUMAN_ACTIVE) ==="
psql_run "select c.status from \"Conversation\" c join \"Customer\" cu on cu.id=c.\"customerId\" where cu.\"identityKey\"='971566609086' order by c.\"createdAt\" desc limit 1;"

echo "=== last 4 messages: id must be present on the AI row, no duplicate AGENT echo ==="
psql_run "select to_char(m.\"createdAt\",'HH24:MI:SS'), m.direction, m.\"senderType\", coalesce(m.\"externalId\",'(null)'), left(coalesce(m.body,''),26) from \"Message\" m join \"Conversation\" c on c.id=m.\"conversationId\" join \"Customer\" cu on cu.id=c.\"customerId\" where cu.\"identityKey\"='971566609086' order by m.\"createdAt\" desc limit 4;"

echo
echo "=== WAHA: presence calls that carried \"typing\" in the last 5 min ==="
docker logs --since 5m waha 2>&1 | grep -c 'typing'
docker logs --since 5m waha 2>&1 | grep -o '"presence":"[a-z]*"' | sort | uniq -c

echo
echo "=== WAHA: last 3 presence request outcomes ==="
docker logs --since 5m waha 2>&1 | grep 'presence' | grep -oE '"statusCode":[0-9]+' | tail -5
