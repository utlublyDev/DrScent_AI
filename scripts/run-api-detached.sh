#!/usr/bin/env bash
# Restart the compiled API without spawning a competing instance.
#
# com.drscent.api is a launchd agent with KeepAlive: if you start a second `node dist/main.js`
# by hand it either loses the bind (EADDRINUSE) or fights the agent for :9200. So when the
# agent is loaded, restart through launchd (kickstart -k = SIGTERM then immediate start).
# Only when no agent exists do we fall back to killing the listener and exec'ing directly.
set -euo pipefail
cd "$HOME/DrScent_AI"

AGENT="gui/$(id -u)/com.drscent.api"
if launchctl print "$AGENT" >/dev/null 2>&1; then
  launchctl kickstart -k "$AGENT"
  for _ in $(seq 1 40); do
    if curl -fsS -m 2 http://127.0.0.1:9200/health >/dev/null 2>&1; then
      echo "API restarted via launchd ($AGENT)"
      exit 0
    fi
    sleep 0.5
  done
  echo "API did not pass /health within 20s" >&2
  exit 1
fi

make stop >/dev/null 2>&1 || true
sleep 1
set -a; . ./.env; set +a
exec node apps/api/dist/main.js
