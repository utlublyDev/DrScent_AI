#!/usr/bin/env bash
set -uo pipefail
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a
psql_run() { docker exec -e PGPASSWORD="$PG_PASSWORD" drscent-postgres psql -U "$PG_USER" -d "$PG_DB" -tA -F' | ' -c "$1"; }
TENANT=$(curl -s -m 5 http://127.0.0.1:9200/api/v1/tenants -H "x-admin-key: $ADMIN_API_KEY" | python3 -c 'import sys,json;print(json.load(sys.stdin)[0]["id"])')

echo "=== decisions by intent (all time) ==="
psql_run "select metadata->>'intent', metadata->>'decision', count(*), round(avg((metadata->>'latencyMs')::numeric)) from \"AuditLog\" where action='agent.decision' group by 1,2 order by 3 desc;"

echo
echo "=== message volume ==="
psql_run "select direction, \"senderType\", count(*) from \"Message\" group by 1,2 order by 3 desc;"

echo
echo "=== capability switches ==="
curl -s -m 8 http://127.0.0.1:9200/api/v1/whatsapp/presence -H "x-admin-key: $ADMIN_API_KEY" -H "x-tenant-id: $TENANT" \
 | python3 -c "import sys,json;d=json.load(sys.stdin);print('engine:',d['engine'],'| typing:',d['typingSupported'],'| online:',d['onlineSessions'],'| heartbeat:',d['heartbeatSeconds'],'s')"
grep -E '^(AGENT_AUTO_REPLY_ENABLED|AGENT_CONFIDENCE_THRESHOLD|AGENT_MAX_HISTORY|MEDUSA_BASE_URL|MEDUSA_CURRENCY|LLM_MODEL|LLM_REASONING_EFFORT)=' .env

echo
echo "=== verified identities + OTP health ==="
psql_run "select count(*) filter (where \"emailVerifiedAt\" is not null) as email_verified, count(*) as customers from \"Customer\";"
psql_run "select count(*) as challenges, count(*) filter (where \"consumedAt\" is not null) as consumed from \"EmailChallenge\";"
