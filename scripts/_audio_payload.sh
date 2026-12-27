#!/usr/bin/env bash
set -uo pipefail
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a
psql_run() { docker exec -e PGPASSWORD="$PG_PASSWORD" drscent-postgres psql -U "$PG_USER" -d "$PG_DB" -tA -c "$1"; }

echo "=== the audio message row ==="
psql_run "select id, type, \"externalId\", coalesce(left(body,40),'(null)'), coalesce(metadata::text,'{}') from \"Message\" where type='AUDIO' order by \"createdAt\" desc limit 2;"

echo
echo "=== its webhook payload, media section ==="
psql_run "select payload::text from \"WebhookEvent\" where payload::text ilike '%oga%' or payload::text ilike '%audio%' order by \"receivedAt\" desc limit 1;" \
  | python3 -c "
import sys,json
raw=sys.stdin.read().strip()
if not raw: print('(no payload found)'); raise SystemExit
d=json.loads(raw)
p=d.get('payload') or {}
print('message type:', p.get('type'))
print('media:', json.dumps(p.get('media'))[:400])
"
