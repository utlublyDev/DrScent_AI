#!/usr/bin/env bash
# Applies the email-verification migration, then regenerates the Prisma client.
set -euo pipefail
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env; set +a
SQL="packages/database/prisma/migrations/20261227190000_email_verification/migration.sql"

echo "=== applying $SQL ==="
docker exec -i -e PGPASSWORD="$PG_PASSWORD" drscent-postgres psql -U "$PG_USER" -d "$PG_DB" -v ON_ERROR_STOP=1 < "$SQL"

echo "=== verifying columns/table ==="
docker exec -e PGPASSWORD="$PG_PASSWORD" drscent-postgres psql -U "$PG_USER" -d "$PG_DB" -tAc \
  "select column_name from information_schema.columns where table_name='Customer' and column_name='emailVerifiedAt';"
docker exec -e PGPASSWORD="$PG_PASSWORD" drscent-postgres psql -U "$PG_USER" -d "$PG_DB" -tAc \
  "select count(*) from information_schema.tables where table_name='EmailChallenge';"

echo "=== prisma generate ==="
npm run prisma:generate 2>&1 | tail -3
