#!/usr/bin/env bash
# Adds the new performance/presence settings once, keeping a timestamped backup.
set -euo pipefail
cd "$HOME/DrScent_AI"
cp .env ".env.bak.$(date +%Y%m%d%H%M%S)"

add() {
  local kv="$1" k="${1%%=*}"
  if grep -q "^${k}=" .env; then
    echo "already set: $k"
  else
    printf '\n# latency + presence (2026-12-27)\n%s\n' "$kv" >> .env
    echo "added: $kv"
  fi
}

add "LLM_REASONING_EFFORT=none"
add "LLM_MAX_OUTPUT_TOKENS=512"
add "AGENT_TYPING_INDICATOR=true"
add "WHATSAPP_PRESENCE_HEARTBEAT_SECONDS=45"

echo '--- resulting lines ---'
grep -nE '^(LLM_REASONING_EFFORT|LLM_MAX_OUTPUT_TOKENS|AGENT_TYPING_INDICATOR|WHATSAPP_PRESENCE_HEARTBEAT_SECONDS)=' .env
