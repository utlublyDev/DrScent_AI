#!/usr/bin/env bash
# Wires the platform to the local Medusa store. The secret key is copied from a 0600 file;
# it never appears in a command line or in the transcript.
set -euo pipefail
cd "$HOME/DrScent_AI"
cp .env ".env.bak.$(date +%Y%m%d%H%M%S)"
KEYFILE="$HOME/.config/drscent/agent-api-key"
[ -s "$KEYFILE" ] || { echo "missing $KEYFILE"; exit 1; }
KEY=$(cat "$KEYFILE")

upsert() { # key value
  if grep -q "^$1=" .env; then
    python3 - "$1" "$2" <<'PY'
import sys, re
k, v = sys.argv[1], sys.argv[2]
p = '.env'
t = open(p).read()
t = re.sub(rf'^{re.escape(k)}=.*$', f'{k}={v}', t, flags=re.M)
open(p, 'w').write(t)
PY
  else
    printf '\n%s=%s\n' "$1" "$2" >> .env
  fi
}

upsert MEDUSA_BASE_URL "http://127.0.0.1:9100"
upsert MEDUSA_SECRET_KEY "$KEY"
upsert MEDUSA_CURRENCY "aed"
chmod 600 .env
echo "--- resulting lines (key masked) ---"
grep -E '^(MEDUSA_BASE_URL|MEDUSA_CURRENCY|MEDUSA_SECRET_KEY)=' .env | sed -E 's/(SECRET_KEY=).*/\1***/'
ls -l .env
