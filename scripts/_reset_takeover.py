#!/usr/bin/env python3
"""Clear a false 'human takeover' on a conversation, without a password ever hitting argv.

The takeover flag is set whenever a message arrives from our own linked phone. Sending the
voice sample through WAHA looked exactly like a human typing, so the bot went quiet on that
chat. This puts the conversation back to AI_ACTIVE and proves the new value.
"""
import os
import pathlib
import stat
import subprocess
import sys
import urllib.parse

ROOT = pathlib.Path(os.path.expanduser("~/DrScent_AI"))
CONV = sys.argv[1] if len(sys.argv) > 1 else "66f85ddc-3b0f-405a-8537-b39a55796347"


def env() -> dict:
    out = {}
    for line in (ROOT / ".env").read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        out[k.strip()] = v.split(" #")[0].strip()
    return out


url = urllib.parse.urlparse(env()["DATABASE_URL"])
user = urllib.parse.unquote(url.username or "")
password = urllib.parse.unquote(url.password or "")
db = (url.path or "/").lstrip("/")
host = url.hostname or "127.0.0.1"
port = url.port or 5432

pgpass = pathlib.Path.home() / ".config" / "drscent" / ".pgpass"
pgpass.write_text(f"{host}:{port}:{db}:{user}:{password}\n")
pgpass.chmod(stat.S_IRUSR | stat.S_IWUSR)

base = ["psql", "-h", str(host), "-p", str(port), "-U", user, "-d", db, "-At", "-v", "ON_ERROR_STOP=1"]
run_env = {**os.environ, "PGPASSFILE": str(pgpass)}

print("before:", subprocess.run(
    base + ["-c", f'SELECT status FROM "Conversation" WHERE id = \'{CONV}\''],
    capture_output=True, text=True, env=run_env).stdout.strip() or "<not found>")

subprocess.run(
    base + ["-c", f'UPDATE "Conversation" SET status = \'AI_ACTIVE\' WHERE id = \'{CONV}\''],
    check=True, capture_output=True, text=True, env=run_env)

print("after :", subprocess.run(
    base + ["-c", f'SELECT status FROM "Conversation" WHERE id = \'{CONV}\''],
    capture_output=True, text=True, env=run_env).stdout.strip())
