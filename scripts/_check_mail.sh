#!/usr/bin/env bash
cd "$HOME/DrScent_AI" || exit 1
echo "=== nodemailer installed? ==="
ls -d node_modules/nodemailer 2>/dev/null || echo "(not installed)"
node -e "try{console.log('nodemailer', require('nodemailer/package.json').version)}catch(e){console.log('nodemailer missing')}"

echo
echo "=== SMTP settings anywhere (keys only) ==="
grep -rhiE '^(SMTP|MAIL|SENDGRID|RESEND|POSTMARK)_' "$HOME/DrScent_AI/.env" "$HOME/dr-scent-medusa/apps/backend/.env" "$HOME/wordpress-stack"/*/.env 2>/dev/null | sed -E 's/=.*/=***/' | sort -u | head -20 || echo "(none)"

echo
echo "=== mail containers running ==="
docker ps --format '{{.Names}}\t{{.Image}}\t{{.Ports}}' 2>/dev/null | grep -iE 'mail|smtp|mailhog|mailpit' || echo "(no mail catcher)"

echo
echo "=== medusa notification providers ==="
grep -rhiE 'sendgrid|notification' "$HOME/dr-scent-medusa/apps/backend/medusa-config.ts" 2>/dev/null | head -5
