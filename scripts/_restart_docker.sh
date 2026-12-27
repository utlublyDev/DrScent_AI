#!/usr/bin/env bash
# Docker Desktop is wedged (CLI hangs, WAHA unreachable) after a pull failed on a full disk.
# Restart it the documented way; container restart policies bring everything back.
set -uo pipefail

echo "=== stopping Docker Desktop ==="
osascript -e 'quit app "Docker"' 2>/dev/null || true
for i in $(seq 1 20); do
  pgrep -f "com.docker.backend" >/dev/null || break
  sleep 1
done
if pgrep -f "com.docker.backend" >/dev/null; then
  echo "still running - sending TERM"
  pkill -TERM -f "com.docker" 2>/dev/null
  sleep 6
fi
if pgrep -f "com.docker.backend" >/dev/null; then
  echo "still running - sending KILL"
  pkill -9 -f "com.docker" 2>/dev/null
  sleep 4
fi
echo "docker processes left: $(pgrep -cf 'com.docker' || true)"

echo "=== starting Docker Desktop ==="
open -a Docker

echo "=== waiting for the daemon ==="
for i in $(seq 1 90); do
  if /usr/local/bin/docker version --format '{{.Server.Version}}' >/dev/null 2>&1; then
    echo "daemon up after ~$((i*2))s: $(/usr/local/bin/docker version --format '{{.Server.Version}}')"
    break
  fi
  sleep 2
done

echo "=== containers ==="
/usr/local/bin/docker ps --format '{{.Names}}\t{{.Status}}' 2>&1 | head -15
