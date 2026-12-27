#!/usr/bin/env bash
cd "$HOME/DrScent_AI" || exit 1
set -a; . ./.env >/dev/null 2>&1; set +a

read -r -d '' SYS <<'EOF'
You are an intent classifier for a perfume store. Return ONLY bare JSON: {"intent":"greeting|product_question|order_status|refund_request|policy|complaint|other","language":"ar|en","confidence":0.0,"requiresBusinessData":true|false,"requiresHuman":true|false}
Allowed intent values exactly: greeting, product_question, order_status, refund_request, policy, complaint, other.
Classify ONLY the last customer message; the history is context.
EOF

read -r -d '' MSG <<'EOF'
History:
customer: مرحبا
agent: أهلاً وسهلاً بك في Dr. Scent! كيف يمكنني مساعدتك؟
customer: عندكم عطر العود الملكي؟ وكم سعره وهل متوفر حالياً؟
EOF

run() {
  local label="$1" extra="$2"
  local t0=$(python3 -c 'import time;print(time.time())')
  python3 - "$SYS" "$MSG" "$extra" <<'PY' > /tmp/req.json
import json,sys
sys_b,msg,extra=sys.argv[1],sys.argv[2],sys.argv[3]
body={"model":__import__('os').environ['LLM_MODEL'],"messages":[{"role":"system","content":sys_b},{"role":"user","content":msg}],"max_tokens":300,"temperature":0}
if extra: body.update(json.loads(extra))
open('/tmp/body.json','w').write(json.dumps(body))
PY
  curl -s -m 120 "https://ollama.com/v1/chat/completions" -H "Authorization: Bearer $OLLAMA_API_KEY" -H 'Content-Type: application/json' -d @/tmp/body.json -o /tmp/r_$label.json
  local t1=$(python3 -c 'import time;print(time.time())')
  python3 - "$label" "$t0" "$t1" <<'PY'
import json,sys
label,t0,t1=sys.argv[1],float(sys.argv[2]),float(sys.argv[3])
d=json.load(open(f'/tmp/r_{label}.json'))
ch=(d.get('choices') or [{}])[0]; m=ch.get('message',{})
u=d.get('usage',{})
r=m.get('reasoning') or ''
print(f"[{label}] wall={t1-t0:.2f}s completion_tokens={u.get('completion_tokens')} reasoning_chars={len(r)} finish={ch.get('finish_reason')}")
print("   content:", (m.get('content') or '')[:120].replace('\n',' '))
PY
}

run reasoning_on '{}'
run reasoning_off '{"reasoning_effort":"none"}'
