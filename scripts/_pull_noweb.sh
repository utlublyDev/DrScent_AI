#!/usr/bin/env bash
# Pull the NOWEB WAHA image (the typing-bubble requirement). Idempotent.
set -uo pipefail
echo "start $(date +%H:%M:%S) free=$(df -h /System/Volumes/Data | tail -1 | awk '{print $4}')"
/usr/local/bin/docker pull devlikeapro/waha:noweb-arm-2026.11.1
rc=$?
echo "pull rc=$rc at $(date +%H:%M:%S)"
/usr/local/bin/docker images | grep -i 'waha' || true
