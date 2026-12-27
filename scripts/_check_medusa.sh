#!/usr/bin/env bash
cd "$HOME/DrScent_AI" || exit 1
echo "=== any Medusa reference in the platform (src only) ==="
grep -rIl --exclude-dir=node_modules --exclude-dir=dist -iE 'medusa' apps packages scripts 2>/dev/null | head -10 || true
echo "count: $(grep -rI --exclude-dir=node_modules --exclude-dir=dist -ic medusa apps packages 2>/dev/null | awk -F: '{s+=$2} END {print s+0}')"

echo
echo "=== commerce tables in the Prisma schema? ==="
grep -nE '^model (Product|ProductVariant|Order|OrderItem|InventoryLevel|Price)' packages/database/prisma/schema.prisma || echo "(none - no Product/Order models)"

echo
echo "=== tools the agent is allowed to use ==="
grep -rn 'availableTools' apps/api/src --include=*.ts | head -5

echo
echo "=== is a Medusa backend even running? ==="
lsof -nP -iTCP:9100 -sTCP:LISTEN 2>/dev/null | tail -2 || echo "(nothing on :9100)"
docker ps --format '{{.Names}}\t{{.Ports}}' 2>/dev/null | grep -i medusa || echo "(no medusa container)"

echo
echo "=== does the customer profile report commerce as connected? ==="
grep -rn 'not_connected\|NOT_CONNECTED' apps/api/src/modules/customers/*.ts | head -5
