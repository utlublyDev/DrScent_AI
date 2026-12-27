#!/usr/bin/env bash
set -uo pipefail
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a
TENANT=$(curl -s -m 5 http://127.0.0.1:9200/api/v1/tenants -H "x-admin-key: $ADMIN_API_KEY" | python3 -c 'import sys,json;print(json.load(sys.stdin)[0]["id"])')
H=(-H "x-admin-key: $ADMIN_API_KEY" -H "x-tenant-id: $TENANT")

echo "=== health ==="
curl -s -m 8 http://127.0.0.1:9200/health -o /tmp/h.json -w '%{http_code}\n'
python3 -c "import json;d=json.load(open('/tmp/h.json'));print({k:(v.get('status') if isinstance(v,dict) else v) for k,v in (d.get('dependencies') or d).items()})" 2>/dev/null || head -c 200 /tmp/h.json
echo
echo "=== customer profile: commerce section ==="
CID=$(docker exec -e PGPASSWORD="$PG_PASSWORD" drscent-postgres psql -U "$PG_USER" -d "$PG_DB" -tAc "select id from \"Customer\" where \"identityKey\"='971525735310';")
curl -s -m 10 "http://127.0.0.1:9200/api/v1/customers/$CID" "${H[@]}" -o /tmp/prof.json
python3 -c "import json;d=json.load(open('/tmp/prof.json'));print(json.dumps(d.get('integrations'),indent=1))"
