#!/usr/bin/env bash
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a

echo "=== SMTP keys in ~/DrScent_AI/.env? ==="
grep -E '^(SMTP_|MAIL_FROM|OTP_)' .env | sed -E 's/(PASS=).*/\1***/' || echo "(none - no SMTP configured)"

echo
echo "=== effective mail settings from the running process ==="
grep -a 'Mail:' /dev/null 2>/dev/null || true
python3 - <<'PY'
import json, urllib.request
try:
    d = json.load(urllib.request.urlopen('http://127.0.0.1:8025/api/v1/messages', timeout=5))
    msgs = d.get('messages') or []
    print(f"captured messages in the local catcher: {len(msgs)}")
    for m in msgs[:3]:
        print(f"  To: {m.get('To')} | From: {m.get('From')} | Subject: {m.get('Subject')[:60]}")
        print(f"    Created: {m.get('Created')}")
except Exception as e:
    print("mail catcher not reachable:", e)
PY

echo
echo "=== is the catcher a real mailbox? ==="
curl -s -m 5 -o /dev/null -w 'mailpit UI :8025 -> %{http_code}\n' http://127.0.0.1:8025
docker ps --format '{{.Names}}\t{{.Image}}\t{{.Ports}}' | grep -i mailpit
