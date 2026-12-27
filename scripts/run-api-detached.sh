#!/usr/bin/env bash
# Restart the compiled API detached from this shell (survives the agent session).
cd "$HOME/DrScent_AI" || exit 1
make stop >/dev/null 2>&1
sleep 1
set -a; . ./.env; set +a
exec node apps/api/dist/main.js
