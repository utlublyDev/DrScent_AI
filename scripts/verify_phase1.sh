#!/usr/bin/env bash
# Phase 1 acceptance: infrastructure up, migrations applied, seed present,
# API healthy, tenant-scoped CRUD works, cross-tenant access is refused.
set -uo pipefail
cd "$(dirname "$0")/.."

API="http://127.0.0.1:9200"
fail=0
say() { printf '%-46s %s\n' "$1" "$2"; }
ok() { say "$1" "OK   $2"; }
bad() { say "$1" "FAIL $2"; fail=1; }

set -a; . ./.env; set +a
ADMIN_KEY="$ADMIN_API_KEY"

echo "== infrastructure"
for c in drscent-postgres drscent-redis drscent-qdrant; do
  S=$(docker inspect -f '{{.State.Status}}' "$c" 2>/dev/null || echo missing)
  [ "$S" = "running" ] && ok "$c" "$S" || bad "$c" "$S"
done
PGHEALTH=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' drscent-postgres)
say "postgres healthcheck" "$PGHEALTH"
REDISHEALTH=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' drscent-redis)
say "redis healthcheck" "$REDISHEALTH"

echo
echo "== database"
TABLES=$(docker exec drscent-postgres psql -U "$PG_USER" -d "$PG_DB" -tAc \
  "select count(*) from information_schema.tables where table_schema='public'")
[ "${TABLES:-0}" -ge 9 ] && ok "tables created" "$TABLES" || bad "tables created" "${TABLES:-0}"
MIGR=$(docker exec drscent-postgres psql -U "$PG_USER" -d "$PG_DB" -tAc \
  "select count(*) from _prisma_migrations where finished_at is not null")
[ "${MIGR:-0}" -ge 1 ] && ok "applied migrations" "$MIGR" || bad "applied migrations" "${MIGR:-0}"
ROW=$(docker exec drscent-postgres psql -U "$PG_USER" -d "$PG_DB" -tAc \
  "select slug||' | customers='||(select count(*) from \"Customer\" c where c.\"tenantId\"=t.id)||' | conversations='||(select count(*) from \"Conversation\" cv where cv.\"tenantId\"=t.id) from \"Tenant\" t order by \"createdAt\" limit 1")
[ -n "$ROW" ] && ok "tenant row" "$ROW" || bad "tenant row" "none"

echo
echo "== api"
CODE=$(curl -s -o /tmp/drscent_health.json -w '%{http_code}' "$API/health")
[ "$CODE" = 200 ] && ok "GET /health" "$CODE" || bad "GET /health" "$CODE"
python3 -c "import json;d=json.load(open('/tmp/drscent_health.json'));print('   status:',d['status'],'| checks:',{k:v['status'] for k,v in d['checks'].items()},'| latency:',{k:v['latencyMs'] for k,v in d['checks'].items()})" 2>/dev/null
LIVE=$(curl -s -o /dev/null -w '%{http_code}' "$API/health/live")
[ "$LIVE" = 200 ] && ok "GET /health/live" "$LIVE" || bad "GET /health/live" "$LIVE"

echo
echo "== auth"
C=$(curl -s -o /dev/null -w '%{http_code}' "$API/api/v1/tenants")
[ "$C" = 401 ] && ok "tenants without admin key" "$C" || bad "tenants without admin key" "$C"
C=$(curl -s -o /dev/null -w '%{http_code}' -H 'x-admin-key: wrong-key-wrong-key' "$API/api/v1/tenants")
[ "$C" = 401 ] && ok "tenants with wrong admin key" "$C" || bad "tenants with wrong admin key" "$C"
C=$(curl -s -o /dev/null -w '%{http_code}' -H "x-admin-key: $ADMIN_KEY" "$API/api/v1/tenants")
[ "$C" = 200 ] && ok "tenants with admin key" "$C" || bad "tenants with admin key" "$C"

echo
echo "== tenant isolation"
TID=$(curl -s -H "x-admin-key: $ADMIN_KEY" "$API/api/v1/tenants" | python3 -c "import sys,json;print(json.load(sys.stdin)[0]['id'])" 2>/dev/null)
[ -n "${TID:-}" ] && ok "resolved tenant id" "${TID:0:8}..." || bad "resolved tenant id" "none"
C=$(curl -s -o /dev/null -w '%{http_code}' "$API/api/v1/customers")
[ "$C" = 401 ] && ok "customers without tenant header" "$C" || bad "customers without tenant header" "$C"
C=$(curl -s -o /dev/null -w '%{http_code}' -H 'x-tenant-id: 00000000-0000-0000-0000-000000000000' "$API/api/v1/customers")
[ "$C" = 401 ] && ok "customers with unknown tenant" "$C" || bad "customers with unknown tenant" "$C"
BODY=$(curl -s -H "x-tenant-id: $TID" "$API/api/v1/customers?limit=5")
N=$(printf '%s' "$BODY" | python3 -c "import sys,json;print(len(json.load(sys.stdin)['items']))" 2>/dev/null)
[ "${N:-0}" -ge 1 ] && ok "customers listed for tenant" "$N" || bad "customers listed for tenant" "${N:-0}"

echo
echo "== write path (create customer -> read back from postgres -> delete)"
PHONE="9715$((RANDOM))0000"
NEW=$(curl -s -H "x-tenant-id: $TID" -H 'Content-Type: application/json' \
  -d "{\"phoneNumber\":\"+$PHONE\",\"fullName\":\"Acceptance Probe\",\"preferredLanguage\":\"en\"}" \
  "$API/api/v1/customers")
CID=$(printf '%s' "$NEW" | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))" 2>/dev/null)
if [ -n "$CID" ]; then
  ok "created customer" "${CID:0:8}..."
  DBROW=$(docker exec drscent-postgres psql -U "$PG_USER" -d "$PG_DB" -tAc \
    "select \"fullName\"||' '||\"normalizedPhone\" from \"Customer\" where id='$CID'")
  [ -n "$DBROW" ] && ok "read back from postgres" "$DBROW" || bad "read back from postgres" "not found"
  AUDIT=$(docker exec drscent-postgres psql -U "$PG_USER" -d "$PG_DB" -tAc \
    "select count(*) from \"AuditLog\" where \"resourceId\"='$CID' and action='customer.created'")
  [ "${AUDIT:-0}" -ge 1 ] && ok "audit log written" "$AUDIT row(s)" || bad "audit log written" "0 rows"
  docker exec drscent-postgres psql -U "$PG_USER" -d "$PG_DB" -q -c "delete from \"AuditLog\" where \"resourceId\"='$CID'; delete from \"Customer\" where id='$CID';" >/dev/null
  GONE=$(docker exec drscent-postgres psql -U "$PG_USER" -d "$PG_DB" -tAc "select count(*) from \"Customer\" where id='$CID'")
  [ "$GONE" = 0 ] && ok "probe row cleaned up" "0 rows left" || bad "probe row cleaned up" "$GONE rows left"
else
  bad "created customer" "$(printf '%s' "$NEW" | head -c 200)"
fi

echo
echo "== validation"
# "abc" is a schema violation (400); "12ab" passes the schema but cannot be
# normalized to E.164, which must be 422 PHONE_UNVERIFIABLE - not a guess.
C=$(curl -s -o /tmp/drscent_bad.json -w '%{http_code}' -H "x-tenant-id: $TID" -H 'Content-Type: application/json' \
  -d '{"phoneNumber":"12ab"}' "$API/api/v1/customers")
[ "$C" = 422 ] && ok "rejects unverifiable phone (422)" "$C" || bad "rejects unverifiable phone (422)" "$C"
C=$(curl -s -o /dev/null -w '%{http_code}' -H "x-tenant-id: $TID" -H 'Content-Type: application/json' \
  -d '{"phoneNumber":"abc"}' "$API/api/v1/customers")
[ "$C" = 400 ] && ok "rejects schema-invalid payload (400)" "$C" || bad "rejects schema-invalid payload (400)" "$C"
C=$(curl -s -o /dev/null -w '%{http_code}' -H "x-tenant-id: $TID" -H 'Content-Type: application/json' \
  -d '{"phoneNumber":"123456789012345@lid"}' "$API/api/v1/customers")
[ "$C" = 422 ] && ok "rejects WhatsApp @lid identity (422)" "$C" || bad "rejects WhatsApp @lid identity (422)" "$C"
C=$(curl -s -o /dev/null -w '%{http_code}' -H "x-admin-key: $ADMIN_KEY" -H 'Content-Type: application/json' \
  -d '{"slug":"A","name":"x"}' "$API/api/v1/tenants")
[ "$C" = 400 ] && ok "rejects invalid tenant payload" "$C" || bad "rejects invalid tenant payload" "$C"

echo
if [ "$fail" = 0 ]; then echo "RESULT: phase 1 acceptance passed"; else echo "RESULT: FAILURES above"; fi
exit "$fail"
