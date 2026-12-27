#!/usr/bin/env bash
B="$HOME/dr-scent-medusa/apps/backend/.env"
W="$HOME/dr-scent-web/.env.local"
echo "=== backend .env keys (values masked) ==="
sed -E 's/=.*/=***/' "$B" 2>/dev/null
echo
echo "=== web .env.local keys (values masked) ==="
sed -E 's/=.*/=***/' "$W" 2>/dev/null

echo
echo "=== public store config (safe to show) ==="
grep -E 'NEXT_PUBLIC_MEDUSA_BACKEND_URL|NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY' "$W" 2>/dev/null | sed -E 's/(PUBLISHABLE_KEY=).{6}.*/\1pk_***/'
