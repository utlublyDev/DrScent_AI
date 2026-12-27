#!/usr/bin/env bash
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a
S=session_01mavjsaqakqpg0sfbthhxe4vf
B=http://127.0.0.1:3010
H1="X-Api-Key: $WAHA_API_KEY"
psql_run() { docker exec -e PGPASSWORD="$PG_PASSWORD" drscent-postgres psql -U "$PG_USER" -d "$PG_DB" -tA -F',' -c "$1"; }

echo "=== real customers: identity vs chat address ==="
psql_run "select c.\"identityKey\", c.\"identityKind\", c.\"waIdentity\", c.status, count(m.id) msgs from \"Customer\" c left join \"Conversation\" cv on cv.\"customerId\"=c.id left join \"Message\" m on m.\"conversationId\"=cv.id group by 1,2,3,4 order by msgs desc limit 10;"

echo
echo "=== conversations that actually hold messages (tenant + status) ==="
psql_run "select cv.id, cv.status, cu.\"identityKey\", cu.\"waIdentity\", (select count(*) from \"Message\" m where m.\"conversationId\"=cv.id) n from \"Conversation\" cv join \"Customer\" cu on cu.id=cv.\"customerId\" order by n desc limit 8;"

echo
echo "=== WAHA: what does it know about that contact? (check-exists) ==="
curl -s -m 10 "$B/api/contacts/check-exists?phone=971525735310&session=$S" -H "$H1" -w '\n[http %{http_code}]\n'
