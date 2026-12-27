#!/usr/bin/env python3
"""Read the raw order totals from Medusa so the money bug is decided by data, not opinion."""
import base64
import os
import pathlib
import sys
import urllib.parse
import urllib.request

ROOT = pathlib.Path(os.path.expanduser("~/DrScent_AI"))
EMAIL = sys.argv[1] if len(sys.argv) > 1 else "hossam-majed@outlook.com"


def env():
    out = {}
    for line in (ROOT / ".env").read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        out[k.strip()] = v.split(" #")[0].strip()
    return out


E = env()
base = E.get("MEDUSA_BASE_URL", "http://127.0.0.1:9100").rstrip("/")
key = E.get("MEDUSA_SECRET_KEY", "")
url = f"{base}/admin/orders?" + urllib.parse.urlencode({
    "limit": "10",
    "q": EMAIL,
    "fields": "id,display_id,email,status,total,subtotal,tax_total,shipping_total,currency_code,created_at",
})
req = urllib.request.Request(url, headers={
    "authorization": "Basic " + base64.b64encode(key.encode()).decode(),
    "accept": "application/json",
})
try:
    with urllib.request.urlopen(req, timeout=20) as r:
        import json
        body = json.load(r)
except Exception as e:  # noqa: BLE001
    detail = getattr(e, "read", lambda: b"")()[:200]
    print("request failed:", e, detail)
    raise SystemExit(1)

orders = body.get("orders", [])
print(f"{len(orders)} order(s) matching q={EMAIL}\n")
for o in orders:
    print(f"  display #{o.get('display_id')}  email={o.get('email')}  currency={o.get('currency_code')}")
    for f in ("subtotal", "tax_total", "shipping_total", "total"):
        print(f"      {f:16} raw={o.get(f)!r}")
    print()
