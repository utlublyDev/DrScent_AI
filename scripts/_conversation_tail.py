#!/usr/bin/env python3
"""Read-only view of the last messages in a conversation, so we can see what was said and
whether anything was answered."""
import os
import pathlib
import stat
import subprocess
import sys
import urllib.parse

ROOT = pathlib.Path(os.path.expanduser("~/DrScent_AI"))
CONV = sys.argv[1] if len(sys.argv) > 1 else "66f85ddc-3b0f-405a-8537-b39a55796347"
LIMIT = sys.argv[2] if len(sys.argv) > 2 else "12"


def env():
    out = {}
    for line in (ROOT / ".env").read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        out[k.strip()] = v.split(" #")[0].strip()
    return out


url = urllib.parse.urlparse(env()["DATABASE_URL"])
pgpass = pathlib.Path.home() / ".config" / "drscent" / ".pgpass"
pgpass.write_text(
    f"{url.hostname}:{url.port or 5432}:{(url.path or '/').lstrip('/')}:"
    f"{urllib.parse.unquote(url.username or '')}:{urllib.parse.unquote(url.password or '')}\n")
pgpass.chmod(stat.S_IRUSR | stat.S_IWUSR)

sql = f"""
SELECT to_char(m."createdAt", 'HH24:MI:SS') AS at,
       m.direction,
       m."senderType",
       left(coalesce(m.body, '(no text)'), 70) AS body,
       coalesce(m.status::text, '-') AS del
FROM "Message" m
WHERE m."conversationId" = '{CONV}'
ORDER BY m."createdAt" DESC
LIMIT {LIMIT};
"""
base = ["psql", "-h", url.hostname, "-p", str(url.port or 5432), "-U",
        urllib.parse.unquote(url.username or ""), "-d", (url.path or "/").lstrip("/"),
        "-c", sql]
out = subprocess.run(base, capture_output=True, text=True,
                     env={**os.environ, "PGPASSFILE": str(pgpass)})
print(out.stdout or out.stderr)
