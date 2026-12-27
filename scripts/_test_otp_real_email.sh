#!/usr/bin/env bash
# Real end-to-end: OTP to the owner's Gmail inbox, read back with IMAP (same app password),
# then verified in the backend and an order question answered.
set -uo pipefail
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a
S=session_01mavjsaqakqpg0sfbthhxe4vf
LID=16347299840037@lid
GMAIL="hossammasoud1993@gmail.com"
PROBE="$HOME/.hermes/skills/software-development/whatsapp-ai-service-platform/scripts/signed_webhook_probe.py"
psql_run() { docker exec -e PGPASSWORD="$PG_PASSWORD" drscent-postgres psql -U "$PG_USER" -d "$PG_DB" -tA -c "$1"; }

say() {
  echo; echo "CUSTOMER: $1"
  python3 "$PROBE" --url "http://127.0.0.1:9200/api/v1/webhooks/waha" --secret "$WAHA_WEBHOOK_SECRET" \
    --session "$S" --from "$LID" --text "$1" >/dev/null 2>&1
  sleep 10
  psql_run "select coalesce(left(body,140),'(none)') from \"Message\" m join \"Conversation\" c on c.id=m.\"conversationId\" join \"Customer\" cu on cu.id=c.\"customerId\" where cu.\"identityKey\"='971525735310' and m.direction='OUTBOUND' order by m.\"createdAt\" desc limit 1;" | sed 's/^/BOT:      /'
}

psql_run "update \"Customer\" set \"emailVerifiedAt\"=null, email=null where \"identityKey\"='971525735310'; update \"Conversation\" set status='AI_ACTIVE' where id=(select c.id from \"Conversation\" c join \"Customer\" cu on cu.id=c.\"customerId\" where cu.\"identityKey\"='971525735310' order by c.\"lastMessageAt\" desc nulls last limit 1);" >/dev/null

say "وين طلبي؟"
say "بريدي $GMAIL"

echo
echo "=== reading the code from the Gmail inbox over IMAP ==="
CODE=$(python3 - <<'PY'
import imaplib, email, re, time, pathlib
pw = pathlib.Path('~/DrScent_AI/.smtp.pass').expanduser().read_text().strip().replace(' ', '')
code = ''
for attempt in range(6):
    try:
        m = imaplib.IMAP4_SSL('imap.gmail.com', 993)
        m.login('hossammasoud1993@gmail.com', pw)
        m.select('INBOX')
        # imaplib needs the (non-ASCII) search term as UTF-8 bytes, otherwise it dies with
        # "'ascii' codec can't encode characters".
        typ, data = m.search(None, 'SUBJECT', '"كود التحقق"'.encode('utf-8'))
        ids = data[0].split()
        if ids:
            typ, msg_data = m.fetch(ids[-1], '(RFC822)')
            msg = email.message_from_bytes(msg_data[0][1])
            body = ''
            if msg.is_multipart():
                for part in msg.walk():
                    if part.get_content_type() in ('text/plain', 'text/html'):
                        body += part.get_payload(decode=True).decode('utf-8', 'ignore')
            else:
                body = msg.get_payload(decode=True).decode('utf-8', 'ignore')
            found = re.findall(r'\b\d{6}\b', body)
            if found:
                code = found[0]
                break
        m.logout()
    except Exception as e:
        print('  imap attempt', attempt + 1, 'failed:', e, file=__import__('sys').stderr)
    time.sleep(5)
print(code)
PY
)
echo "code from inbox: ${CODE:-<not found>}"

if [ -n "$CODE" ]; then
  say "$CODE"
  say "وين طلبي؟"
fi

echo
echo "=== final identity state ==="
psql_run "select 'email=' || coalesce(email,'(none)') || ' | verified=' || coalesce(\"emailVerifiedAt\"::text,'no') from \"Customer\" where \"identityKey\"='971525735310';"
