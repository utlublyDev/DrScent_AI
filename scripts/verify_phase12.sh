#!/usr/bin/env bash
# Phase 12 acceptance run: the website channel, end to end, against the live API.
#
#   session -> message (channel=WEB) -> agent reply on the stream -> audit journal
#   escalation -> human reply over the API -> AI silent -> resume
#   anonymous order question yields nothing -> email OTP -> real order data
#   phone OTP over WhatsApp -> Phase 3 merge -> cross-channel recall
#   bad token / wrong origin / other tenant / rate limit all refused
#
# The Python helper owns the logic (same shape as verify_phase2/3/4); this wrapper only
# checks the API is up and then runs it, so `make verify-phase12` is one command.
set -euo pipefail

API="${DRSCENT_API:-http://127.0.0.1:9200}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if ! curl -fsS -m 5 -o /dev/null "$API/health"; then
  echo "API is not healthy at $API - start it first (make start)" >&2
  exit 1
fi

exec python3 "$ROOT/scripts/verify_phase12.py"
