#!/usr/bin/env python3
"""Quotes MAIL_FROM so `. ./.env` stops breaking on the < > characters, and verifies the
file can be sourced by bash again."""
import os
import subprocess

path = os.path.expanduser("~/DrScent_AI/.env")
lines = open(path).read().splitlines()
out = []
fixed = False
for line in lines:
    if line.startswith("MAIL_FROM=") and not line.startswith('MAIL_FROM="'):
        value = line.split("=", 1)[1].strip()
        out.append(f'MAIL_FROM="{value}"')
        fixed = True
    else:
        out.append(line)
open(path, "w").write("\n".join(out) + "\n")
print("quoted MAIL_FROM:", fixed)

# Prove bash can source it now.
res = subprocess.run(["bash", "-c", f"set -a; . {path}; set +a; echo MAIL_FROM=$MAIL_FROM; echo SMTP_HOST=$SMTP_HOST"],
                     capture_output=True, text=True)
print(res.stdout.strip() or res.stderr.strip())
