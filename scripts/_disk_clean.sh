#!/usr/bin/env bash
# Safe-to-delete caches only (per macos-disk-cleanup skill): everything here rebuilds itself.
# No project source, no node_modules of running apps, no user data.
set -uo pipefail
before=$(df -k /System/Volumes/Data | tail -1 | awk '{print $4}')
echo "before: $((before/1024)) MB free"

rm -rf "$HOME/.npm/_cacache" "$HOME/.npm/_npx" 2>/dev/null && echo "cleared npm cache"
rm -rf "$HOME"/.cache/* 2>/dev/null && echo "cleared ~/.cache"
rm -rf "$HOME/.nuget/packages" 2>/dev/null && echo "cleared nuget packages"
rm -rf "$HOME/Library/Caches/pip" "$HOME/Library/Caches/node-gyp" "$HOME/Library/Caches/Homebrew" 2>/dev/null && echo "cleared pip/node-gyp/brew caches"
rm -rf "$HOME/Library/Caches/Google"/* 2>/dev/null && echo "cleared Chrome cache"
rm -rf "$HOME/.expo"/* 2>/dev/null && echo "cleared expo cache"
rm -rf "$HOME/.hermes/cache"/* 2>/dev/null && echo "cleared hermes cache"

sleep 3
after=$(df -k /System/Volumes/Data | tail -1 | awk '{print $4}')
echo "after:  $((after/1024)) MB free"
df -h /System/Volumes/Data | tail -1
