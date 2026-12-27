#!/usr/bin/env bash
set -uo pipefail
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a
psql_run() { docker exec -e PGPASSWORD="$PG_PASSWORD" drscent-postgres psql -U "$PG_USER" -d "$PG_DB" -tA -F' | ' -c "$1"; }

echo "=== last 6 rows: direction, senderType, externalId, status ==="
psql_run "select to_char(\"createdAt\",'HH24:MI:SS'), direction, \"senderType\", status, \"externalId\", left(coalesce(body,''),30) from \"Message\" m join \"Conversation\" c on c.id=m.\"conversationId\" join \"Customer\" cu on cu.id=c.\"customerId\" where cu.\"identityKey\"='971566609086' order by m.\"createdAt\" desc limit 6;"

echo
echo "=== conversation status ==="
psql_run "select c.status, to_char(c.\"lastMessageAt\",'HH24:MI:SS') from \"Conversation\" c join \"Customer\" cu on cu.id=c.\"customerId\" where cu.\"identityKey\"='971566609086' order by c.\"createdAt\" desc limit 1;"
