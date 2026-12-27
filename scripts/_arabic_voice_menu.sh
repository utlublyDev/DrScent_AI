#!/usr/bin/env bash
# Same Arabic sentence in every free female neural voice we can reach, plus the multilingual
# voices speaking Arabic. One page, numbered, so the choice is by ear.
set -uo pipefail
OUT="$HOME/Downloads/drscent-voices-ar"
mkdir -p "$OUT"
TEXT="هلا وسهلا فيك في دكتور سينت 🌸 عندنا عطر عودي للجو مية مل بسعر تسعتعشر درهم وخمسة وتسعين فلس، ومتوفر حالياً. تحب أقول لك أكثر عن مجموعة عودي؟"

VOICES=(
  "ar-AE-FatimaNeural|1 — UAE (Fatima)"
  "ar-SA-ZariyahNeural|2 — Saudi (Zariyah)"
  "ar-EG-SalmaNeural|3 — Egyptian (Salma)"
  "ar-JO-SanaNeural|4 — Jordanian (Sana)"
  "ar-LB-LaylaNeural|5 — Lebanese (Layla)"
  "ar-SY-AmanyNeural|6 — Syrian (Amany)"
  "ar-KW-NouraNeural|7 — Kuwaiti (Noura)"
  "ar-QA-AmalNeural|8 — Qatari (Amal)"
  "ar-BH-LailaNeural|9 — Bahraini (Laila)"
  "ar-OM-AyshaNeural|10 — Omani (Aysha)"
  "en-US-AvaMultilingualNeural|11 — Ava multilingual, speaking Arabic"
  "en-US-EmmaMultilingualNeural|12 — Emma multilingual, speaking Arabic"
)

ROWS=""
for entry in "${VOICES[@]}"; do
  voice="${entry%%|*}"; label="${entry#*|}"
  slug=$(echo "$voice" | tr 'A-Z' 'a-z')
  mp3="$OUT/$slug.mp3"
  python3 -m edge_tts --voice "$voice" --text "$TEXT" --write-media "$mp3" >/dev/null 2>&1 || true
  if [ -s "$mp3" ]; then
    ffmpeg -hide_banner -loglevel error -y -i "$mp3" -c:a libopus -b:a 32k -ar 48000 -ac 1 "$OUT/$slug.ogg" 2>/dev/null
    ROWS+="<div class='row'><b>$label</b><audio controls preload='none' src='$slug.ogg'></audio></div>"
    echo "ok   $label"
  else
    echo "fail $label"
  fi
done

cat > "$OUT/index.html" <<HTML
<!doctype html><meta charset="utf-8"><title>Dr. Scent — Arabic voices</title>
<style>
 body{background:#0b0d10;color:#e6e9ef;font:15px/1.6 -apple-system,Segoe UI,sans-serif;padding:26px;max-width:720px;margin:auto}
 h1{font-size:17px;margin:0 0 4px} p.note{color:#8b95a5;font-size:13px;margin:0 0 18px}
 .row{background:#14181d;border:1px solid #232a33;border-radius:12px;padding:12px 14px;margin:9px 0}
 b{display:block;margin-bottom:6px;font-weight:600;font-size:13px;color:#cfd6e0} audio{width:100%}
</style>
<h1>Pick one Arabic voice</h1>
<p class="note">Same sentence, free Microsoft neural voices. Tell me the number.</p>
$ROWS
HTML
echo "player: $OUT/index.html"
