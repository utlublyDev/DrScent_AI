#!/usr/bin/env bash
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a
echo "=== disk ==="
df -h /System/Volumes/Data | tail -1
echo "=== waha api (:3010) ==="
curl -s -m 6 http://127.0.0.1:3010/api/version -H "X-Api-Key: $WAHA_API_KEY" | head -c 200 || echo "unreachable"
echo
echo "=== waha session ==="
curl -s -m 6 http://127.0.0.1:3010/api/sessions -H "X-Api-Key: $WAHA_API_KEY" | head -c 200 || echo "unreachable"
echo
echo "=== platform api (:9200) ==="
curl -s -m 6 -o /dev/null -w '%{http_code}\n' http://127.0.0.1:9200/health/live
echo "=== docker processes ==="
pgrep -lf 'com.docker' | head -6
