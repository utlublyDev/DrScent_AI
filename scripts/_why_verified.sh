#!/usr/bin/env bash
set -uo pipefail
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a
psql_run() { docker exec -e PGPASSWORD="$PG_PASSWORD" drscent-postgres psql -U "$PG_USER" -d "$PG_DB" -tA -F' | ' -c "$1"; }

echo "=== challenges ==="
psql_run "select to_char(\"createdAt\",'HH24:MI:SS'), email, attempts, coalesce(to_char(\"consumedAt\",'HH24:MI:SS'),'-'), to_char(\"expiresAt\",'HH24:MI:SS') from \"EmailChallenge\" order by \"createdAt\" desc limit 6;"

echo
echo "=== audit: email verification events ==="
psql_run "select to_char(\"createdAt\",'HH24:MI:SS'), action, \"actorType\", metadata::text from \"AuditLog\" where action like '%email%' order by \"createdAt\" desc limit 6;"

echo
echo "=== messages on the conversation, last 8 (what actually arrived) ==="
psql_run "select to_char(m.\"createdAt\",'HH24:MI:SS'), m.direction, m.\"senderType\", left(coalesce(m.body,'(empty)'),44) from \"Message\" m join \"Conversation\" c on c.id=m.\"conversationId\" join \"Customer\" cu on cu.id=c.\"customerId\" where cu.\"identityKey\"='971525735310' order by m.\"createdAt\" desc limit 8;"

echo
echo "=== where else is emailVerifiedAt written? ==="
grep -rn 'emailVerifiedAt' apps/api/src --include=*.ts | grep -v 'select\|//' | head -10
