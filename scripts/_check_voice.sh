#!/usr/bin/env bash
set -uo pipefail
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a

echo "=== how audio is classified on the way in ==="
grep -n "AUDIO\|classify(type" packages/whatsapp/src/providers/waha/waha.provider.ts | head -5

echo
echo "=== what the agent does when a message has no text ==="
grep -n "NO_CUSTOMER_MESSAGE" -B4 -A2 apps/api/src/modules/agents/agent.service.ts | head -12

echo
echo "=== transcription keys available (lengths only, never values) ==="
for k in OPENAI_API_KEY GOOGLE_API_KEY ANTHROPIC_API_KEY; do
  v=$(grep -m1 "^$k=" .env | cut -d= -f2-)
  echo "$k: ${#v} chars"
done

echo
echo "=== does WAHA hand us downloadable media? (settings) ==="
grep -E '^WAHA_EVENTS_DOWNLOAD_MEDIA|^WAHA_API_DOWNLOAD_MEDIA|^WHATSAPP_FILES' "$HOME/waha-stack/waha/.env" || echo "(media download not configured in the WAHA stack)"

echo
echo "=== media files WAHA has stored so far ==="
ls -R "$HOME/waha-stack/waha/media" 2>/dev/null | head -8 || echo "(empty)"

echo
echo "=== any audio messages ever received? ==="
docker exec -e PGPASSWORD="$PG_PASSWORD" drscent-postgres psql -U "$PG_USER" -d "$PG_DB" -tA -F' | ' -c \
  "select type, count(*) from \"Message\" group by 1 order by 2 desc;"
