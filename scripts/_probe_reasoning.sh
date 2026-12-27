#!/usr/bin/env bash
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a

probe() { # label json-extra
  local label="$1" extra="$2"
  local t0=$(python3 -c 'import time;print(time.time())')
  curl -s -m 60 "https://ollama.com/v1/chat/completions" \
    -H "Authorization: Bearer $OLLAMA_API_KEY" -H 'Content-Type: application/json' \
    -d "{\"model\":\"$LLM_MODEL\",\"messages\":[{\"role\":\"user\",\"content\":\"Classify intent of: مرحبا اريد اعرف اسعار العطور\"}],\"max_tokens\":60 $extra}" -o /tmp/p.json
  local t1=$(python3 -c 'import time;print(time.time())')
  python3 - "$label" "$t0" "$t1" <<'PY'
import json,sys
label,t0,t1=sys.argv[1],float(sys.argv[2]),float(sys.argv[3])
d=json.load(open('/tmp/p.json'))
ch=(d.get('choices') or [{}])[0]
m=ch.get('message',{})
r=m.get('reasoning') or ''
print(f"{label}: {t1-t0:.2f}s  content={m.get('content','')[:80]!r}  reasoning_chars={len(r)}  usage={d.get('usage')}")
PY
}

probe "default          " ""
probe "reasoning_effort=none" ',"reasoning_effort":"none"'
probe "think=false      " ',"think":false'
probe "reasoning_effort=low " ',"reasoning_effort":"low"'
