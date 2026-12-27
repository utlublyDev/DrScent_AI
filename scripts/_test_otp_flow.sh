#!/usr/bin/env bash
# Drives the whole email-OTP + order flow through the real WhatsApp pipeline.
# The code is read back from the mail catcher, never from application logs.
set -uo pipefail
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a
S=session_01mavjsaqakqpg0sfbthhxe4vf
LID=16347299840037@lid
PROBE="$HOME/.hermes/skills/software-development/whatsapp-ai-service-platform/scripts/signed_webhook_probe.py"
psql_run() { docker exec -e PGPASSWORD="$PG_PASSWORD" drscent-postgres psql -U "$PG_USER" -d "$PG_DB" -tA -c "$1"; }

say() { # text -> sends a signed inbound and prints the bot's reply
  echo
  echo "CUSTOMER: $1"
  python3 "$PROBE" --url "http://127.0.0.1:9200/api/v1/webhooks/waha" --secret "$WAHA_WEBHOOK_SECRET" \
    --session "$S" --from "$LID" --text "$1" >/dev/null 2>&1
  sleep 9
  psql_run "select coalesce(left(body,150),'(none)') from \"Message\" m join \"Conversation\" c on c.id=m.\"conversationId\" join \"Customer\" cu on cu.id=c.\"customerId\" where cu.\"identityKey\"='971525735310' and m.direction='OUTBOUND' order by m.\"createdAt\" desc limit 1;" | sed 's/^/BOT:      /'
}

echo "=== state before ==="
psql_run "select 'email=' || coalesce(email,'(none)') || ' verified=' || coalesce(\"emailVerifiedAt\"::text,'no') from \"Customer\" where \"identityKey\"='971525735310';"

# reset verification so the flow is exercised from scratch
psql_run "update \"Customer\" set \"emailVerifiedAt\"=null where \"identityKey\"='971525735310'; update \"Conversation\" set status='AI_ACTIVE' where id=(select c.id from \"Conversation\" c join \"Customer\" cu on cu.id=c.\"customerId\" where cu.\"identityKey\"='971525735310' order by c.\"lastMessageAt\" desc nulls last limit 1);" >/dev/null

say "وين طلبي؟ ابغى اعرف حالة الطلب"
say "بريدي demo@dr-scent.test"
echo
echo "=== code as delivered to the mailbox ==="
CODE=$(curl -s -m 8 http://127.0.0.1:8025/api/v1/messages | python3 -c "
import sys,json,re
d=json.load(sys.stdin)
msgs=d.get('messages') or []
if not msgs: print(''); raise SystemExit
m=msgs[0]
import urllib.request
mid=m['ID']
body=json.load(urllib.request.urlopen(f'http://127.0.0.1:8025/api/v1/message/{mid}'))
text=(body.get('Text') or '')+ ' ' + (body.get('HTML') or '')
codes=re.findall(r'\b\d{6}\b', text)
print(codes[0] if codes else '')
")
echo "code found in mailbox: ${CODE:-<none>}"

if [ -n "$CODE" ]; then
  say "000000"
  say "$CODE"
  say "وين طلبي؟ ابغى اعرف حالة الطلب"
fi

echo
echo "=== final state ==="
psql_run "select 'email=' || coalesce(email,'(none)') || ' verified=' || coalesce(\"emailVerifiedAt\"::text,'no') from \"Customer\" where \"identityKey\"='971525735310';"
psql_run "select 'challenges=' || count(*) from \"EmailChallenge\";"
