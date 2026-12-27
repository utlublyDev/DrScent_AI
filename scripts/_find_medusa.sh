#!/usr/bin/env bash
echo "=== process on :9100 ==="
ps -o pid=,command= -p $(lsof -nP -iTCP:9100 -sTCP:LISTEN -t | head -1) 2>/dev/null | cut -c1-200

echo
echo "=== candidate medusa projects in ~ ==="
ls -d ~/*medusa* ~/*Medusa* ~/Desktop/*medusa* 2>/dev/null | head
for d in ~/*medusa*; do [ -d "$d" ] && echo "--- $d"; done

echo
echo "=== medusa-ish env keys in DrScent_AI/.env (masked) ==="
grep -iE 'MEDUSA|COMMERCE|STORE_' "$HOME/DrScent_AI/.env" 2>/dev/null | sed -E 's/(KEY|SECRET|PASSWORD|TOKEN)=.*/\1=***/' || echo "(none)"

echo
echo "=== publishable key / admin creds anywhere obvious ==="
grep -rlI --exclude-dir=node_modules --exclude-dir=.git -iE 'MEDUSA_ADMIN|MEDUSA_BACKEND|PUBLISHABLE_API_KEY' "$HOME" --include='.env*' 2>/dev/null | head -6
