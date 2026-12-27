#!/usr/bin/env bash
# Wires Gmail SMTP for OTP delivery. The password is read from a 0600 file and never printed.
set -euo pipefail
cd "$HOME/DrScent_AI"
chmod 600 .smtp.pass
PASS=$(tr -d ' \n' < .smtp.pass)

cp .env ".env.bak.$(date +%Y%m%d%H%M%S)"

python3 - "$PASS" <<'PY'
import re, sys
password = sys.argv[1]
kv = {
    'SMTP_HOST': 'smtp.gmail.com',
    'SMTP_PORT': '587',
    'SMTP_SECURE': 'false',
    'SMTP_USER': 'hossammasoud1993@gmail.com',
    'SMTP_PASS': password,
    'MAIL_FROM': 'Dr. Scent <hossammasoud1993@gmail.com>',
}
path = '.env'
text = open(path).read()
for k, v in kv.items():
    line = f'{k}={v}'
    if re.search(rf'^{k}=.*$', text, flags=re.M):
        text = re.sub(rf'^{k}=.*$', line, text, flags=re.M)
    else:
        text += ('\n' if text.endswith('\n') else '\n\n') + line + '\n'
open(path, 'w').write(text)
print('updated:', ', '.join(kv.keys()))
PY

chmod 600 .env
echo '--- resulting SMTP lines (password masked) ---'
grep -E '^SMTP_|^MAIL_FROM=' .env | sed -E 's/(SMTP_PASS=).*/\1***/'
ls -l .env .smtp.pass | awk '{print $1, $3, $4, $9}'
