#!/usr/bin/env bash
echo "=== TRUE free space (data volume) ==="
df -h /System/Volumes/Data | tail -1

echo
echo "=== top hidden dirs in ~ ==="
du -sh ~/.[!.]* 2>/dev/null | sort -rh | head -18

echo
echo "=== ~/Library/Caches ==="
du -sh ~/Library/Caches/* 2>/dev/null | sort -rh | head -12

echo
echo "=== ~/Library/Application Support ==="
du -sh ~/Library/"Application Support"/* 2>/dev/null | sort -rh | head -10

echo
echo "=== known dev caches ==="
du -sh ~/.npm ~/Library/Caches/pnpm ~/.ollama ~/Library/Developer/CoreSimulator ~/.nuget ~/.cache 2>/dev/null

echo
echo "=== Docker VM data (sparse) ==="
du -sh ~/Library/Containers/com.docker.docker/Data/vms 2>/dev/null
ls -lh ~/Library/Containers/com.docker.docker/Data/vms/0/data/Docker.raw 2>/dev/null

echo
echo "=== Time Machine local snapshots (purgeable) ==="
tmutil listlocalsnapshots / 2>/dev/null | head -10
