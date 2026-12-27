#!/usr/bin/env bash
# Once a free Google AI Studio key exists: find the TTS model, render the same Arabic and
# English sentence in every female Gemini voice, and build a numbered player to choose from.
set -uo pipefail
KEYFILE="$HOME/.config/drscent/google-ai.key"
OUT="$HOME/Downloads/drscent-voices-gemini"
AR="هلا وسهلا فيك في دكتور سينت 🌸 عندنا عطر عودي للجو مية مل بسعر تسعتعشر درهم وخمسة وتسعين فلس، ومتوفر حالياً. تحب أقول لك أكثر عن مجموعة عودي؟"
EN="Hi there, welcome to Dr. Scent. The Oudy mini fabric spray is nineteen ninety five dirhams and it is in stock right now. Would you like to hear more about the collection?"

if [ ! -s "$KEYFILE" ]; then
  echo "missing free key: save it to $KEYFILE (aistudio.google.com/apikey)"
  exit 1
fi
KEY=$(tr -d ' \n' < "$KEYFILE")
mkdir -p "$OUT"

echo "=== TTS models visible to this key ==="
MODELS=$(curl -s -m 20 "https://generativelanguage.googleapis.com/v1beta/models?key=$KEY" \
  | python3 -c "
import sys, json
d = json.load(sys.stdin)
names = [m['name'].split('/')[-1] for m in d.get('models', [])]
tts = [n for n in names if 'tts' in n.lower()]
print('\n'.join(tts) if tts else '\n'.join(names[:20]))
")
echo "$MODELS" | sed 's/^/  /'
MODEL=$(echo "$MODELS" | grep -i 'flash.*tts' | head -1)
[ -z "$MODEL" ] && MODEL=$(echo "$MODELS" | grep -i tts | head -1)
echo "using model: ${MODEL:-<none>}"
[ -z "$MODEL" ] && exit 1

VOICES=(Aoede Kore Leda Zephyr Callirrhoe Autonoe Despina Erinome Laomedeia Achernar)
say_line() { # voice text out
  python3 - "$1" "$2" "$3" "$MODEL" "$KEY" <<'PY'
import base64, json, sys, urllib.request
voice, text, out, model, key = sys.argv[1:6]
body = {
    "contents": [{"parts": [{"text": text}]}],
    "generationConfig": {
        "responseModalities": ["AUDIO"],
        "speechConfig": {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": voice}}},
    },
}
req = urllib.request.Request(
    f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
    data=json.dumps(body).encode(),
    headers={"x-goog-api-key": key, "content-type": "application/json"},
)
try:
    with urllib.request.urlopen(req, timeout=60) as r:
        d = json.load(r)
    parts = d["candidates"][0]["content"]["parts"]
    inline = next(p["inlineData"] for p in parts if "inlineData" in p)
    pcm = base64.b64decode(inline["data"])
    open(out + ".pcm", "wb").write(pcm)
    print("ok")
except Exception as e:
    print("fail:", str(e)[:120])
PY
}

ROWS=""
for v in "${VOICES[@]}"; do
  slug=$(echo "$v" | tr 'A-Z' 'a-z')
  res=$(say_line "$v" "$AR" "$OUT/ar-$slug")
  if [ "$res" = "ok" ]; then
    ffmpeg -hide_banner -loglevel error -y -f s16le -ar 24000 -ac 1 -i "$OUT/ar-$slug.pcm" \
      -c:a libopus -b:a 32k -ar 48000 -ac 1 "$OUT/ar-$slug.ogg"
    ROWS+="<div class='row'><b>Arabic — $v</b><audio controls preload='none' src='ar-$slug.ogg'></audio></div>"
    echo "ok   AR $v"
  else
    echo "$res <- AR $v"
  fi
done

# English sample from the first working voice, so both languages are covered in the same page
for v in Aoede Kore Leda; do
  slug=$(echo "$v" | tr 'A-Z' 'a-z')
  res=$(say_line "$v" "$EN" "$OUT/en-$slug")
  [ "$res" = "ok" ] || continue
  ffmpeg -hide_banner -loglevel error -y -f s16le -ar 24000 -ac 1 -i "$OUT/en-$slug.pcm" \
    -c:a libopus -b:a 32k -ar 48000 -ac 1 "$OUT/en-$slug.ogg"
  ROWS+="<div class='row'><b>English — $v</b><audio controls preload='none' src='en-$slug.ogg'></audio></div>"
  echo "ok   EN $v"
done

cat > "$OUT/index.html" <<HTML
<!doctype html><meta charset="utf-8"><title>Dr. Scent — Gemini voices</title>
<style>
 body{background:#0b0d10;color:#e6e9ef;font:15px/1.6 -apple-system,Segoe UI,sans-serif;padding:26px;max-width:720px;margin:auto}
 h1{font-size:17px;margin:0 0 4px} p.note{color:#8b95a5;font-size:13px;margin:0 0 18px}
 .row{background:#14181d;border:1px solid #232a33;border-radius:12px;padding:12px 14px;margin:9px 0}
 b{display:block;margin-bottom:6px;font-size:13px;color:#cfd6e0} audio{width:100%}
</style>
<h1>Gemini TTS — pick the voice (model: $MODEL)</h1>
<p class="note">Free tier. Tell me which one, and whether it sounds human enough.</p>
$ROWS
HTML
echo "player: $OUT/index.html"
