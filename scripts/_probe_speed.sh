#!/usr/bin/env bash
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a

echo "=== listening ports ==="
lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | grep -E ':(9200|3010|6380|5435|6335|3000) ' || echo "none of interest"

echo
echo "=== api health ==="
curl -s -m 6 http://127.0.0.1:9200/api/v1/health || echo "(no response)"
echo

echo "=== waha session status ==="
curl -s -m 6 "http://127.0.0.1:3010/api/sessions" -H "X-Api-Key: $WAHA_API_KEY" | head -c 1200
echo

echo "=== waha container stats (cpu/mem sample) ==="
docker stats --no-stream --format '{{.Name}} cpu={{.CPUPerc}} mem={{.MemUsage}}' 2>/dev/null | grep -Ei 'waha|postgres|redis|qdrant' || echo "(docker stats unavailable)"
