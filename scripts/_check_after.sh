#!/usr/bin/env bash
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a
psql_run() { docker exec -e PGPASSWORD="$PG_PASSWORD" drscent-postgres psql -U "$PG_USER" -d "$PG_DB" -tA -F',' -c "$1"; }

echo "=== decisions since the restart (13:57+) ==="
psql_run "select to_char(\"createdAt\",'HH24:MI:SS'), metadata->>'decision', metadata->>'intent', metadata->>'latencyMs', metadata->>'calls', metadata->>'completionTokens', metadata->>'promptTokens' from \"AuditLog\" where action='agent.decision' and \"createdAt\" > now() - interval '25 minutes' order by \"createdAt\" desc limit 14;"

echo
echo "=== answer-path only: before vs after ==="
psql_run "select case when metadata->>'completionTokens'::int >= 60 then 'before(reasoning)' else 'after(no reasoning)' end grp, count(*), round(avg((metadata->>'latencyMs')::numeric)) avg_ms, round(avg((metadata->>'completionTokens')::numeric)) avg_ctok, round(avg((metadata->>'promptTokens')::numeric)) avg_ptok from \"AuditLog\" where action='agent.decision' and metadata->>'decision'='answer' group by 1 order by 2 desc;"

echo
echo "=== typing / read-receipt guard: warnings in the last 200 log lines ==="
tail -200 /tmp/drscent-api.log 2>/dev/null | grep -cE 'Typing indicator|Read receipt failed' || true
