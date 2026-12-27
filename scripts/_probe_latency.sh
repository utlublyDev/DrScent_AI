#!/usr/bin/env bash
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a

psql_run() { docker exec -e PGPASSWORD="$PG_PASSWORD" drscent-postgres psql -U "$PG_USER" -d "$PG_DB" -tA -F',' -c "$1"; }

echo "=== last 12 agent decisions ==="
psql_run "select to_char(\"createdAt\",'MM-DD HH24:MI:SS'), metadata->>'decision', metadata->>'intent', metadata->>'latencyMs', metadata->>'calls', metadata->>'completionTokens' from \"AuditLog\" where action='agent.decision' order by \"createdAt\" desc limit 12;"

echo
echo "=== end-to-end: customer msg -> next AI msg, per conversation ==="
psql_run "
with msgs as (
  select \"conversationId\", \"createdAt\", \"senderType\",
         lead(\"senderType\") over (partition by \"conversationId\" order by \"createdAt\") nxt_type,
         lead(\"createdAt\") over (partition by \"conversationId\" order by \"createdAt\") nxt_at
  from \"Message\"
)
select \"conversationId\", to_char(\"createdAt\",'MM-DD HH24:MI:SS'),
       round(extract(epoch from (nxt_at - \"createdAt\"))::numeric, 2) as latency_s
from msgs where \"senderType\"='CUSTOMER' and nxt_type='AI' order by \"createdAt\" desc limit 12;"

echo
echo "=== outbound message directions breakdown ==="
psql_run "select direction, \"senderType\", count(*) from \"Message\" group by 1,2 order by 3 desc;"
