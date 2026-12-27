#!/usr/bin/env bash
# whisper.cpp's server keeps the model in memory: one load, then ~sub-second per note.
set -uo pipefail
MODEL="$HOME/.config/drscent/models/ggml-small.bin"
SRC="$HOME/waha-stack/waha/media/session_01mavjsaqakqpg0sfbthhxe4vf/3AD0C8A6AB0ED71AD65D.oga"
TMP=$(mktemp -d)
ffmpeg -hide_banner -loglevel error -y -i "$SRC" -ar 16000 -ac 1 -c:a pcm_s16le "$TMP/in.wav"

echo "=== does the build have Metal? ==="
/opt/homebrew/bin/whisper-cli -h 2>&1 | grep -iE 'metal|core ml|blas' | head -3 || echo "(no metal line in help)"

echo "=== starting whisper-server on :8181 (model stays resident) ==="
pkill -f 'whisper-server' 2>/dev/null || true
sleep 1
( /opt/homebrew/bin/whisper-server -m "$MODEL" -p 8181 --host 127.0.0.1 > /tmp/whisper-server.log 2>&1 & )
for i in $(seq 1 40); do curl -s -m 1 -o /dev/null http://127.0.0.1:8181/ && break; sleep 1; done
curl -s -m 3 -o /dev/null -w 'server up -> %{http_code}\n' http://127.0.0.1:8181/

echo "=== transcription latency (3 runs) ==="
for i in 1 2 3; do
  START=$(python3 -c 'import time;print(time.time())')
  OUT=$(curl -s -m 60 -F "file=@$TMP/in.wav" -F "response_format=json" http://127.0.0.1:8181/inference)
  END=$(python3 -c 'import time;print(time.time())')
  python3 - "$OUT" "$START" "$END" "$i" <<'PY'
import json, sys
raw, t0, t1, i = sys.argv[1], float(sys.argv[2]), float(sys.argv[3]), sys.argv[4]
try:
    text = (json.loads(raw).get('text') or '').strip()
except Exception:
    text = raw[:80]
print(f'  run {i}: {t1-t0:.2f}s  ->  {text!r}')
PY
done
rm -rf "$TMP"
