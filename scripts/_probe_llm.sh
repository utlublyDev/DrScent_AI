#!/usr/bin/env bash
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a
S=session_01mavjsaqakqpg0sfbthhxe4vf

echo "=== openapi: presence/typing paths ==="
curl -s -m 10 "http://127.0.0.1:3010/api/swagger-json" | python3 -c '
import sys,json
try: d=json.load(sys.stdin)
except Exception as e: print("no swagger:",e); raise SystemExit
paths=d.get("paths",{})
print("total paths:",len(paths))
for p,v in sorted(paths.items()):
    if any(k in p.lower() for k in ("presence","typing","seen","chat")):
        print(p,"->",list(v.keys()))
'

echo
echo "=== live LLM latency (2 probes, same model as agent) ==="
for i in 1 2; do
  t0=$(python3 -c 'import time;print(time.time())')
  curl -s -m 60 "https://ollama.com/v1/chat/completions" \
    -H "Authorization: Bearer $OLLAMA_API_KEY" -H 'Content-Type: application/json' \
    -d "{\"model\":\"$LLM_MODEL\",\"messages\":[{\"role\":\"user\",\"content\":\"reply with the single word: ok\"}],\"max_tokens\":8}" \
    -o /tmp/llm_probe.json
  t1=$(python3 -c 'import time;print(time.time())')
  python3 -c "print('probe $i: %.2fs' % ($t1-$t0))"
  head -c 300 /tmp/llm_probe.json; echo
done
