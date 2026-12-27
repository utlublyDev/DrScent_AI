#!/usr/bin/env bash
# Generates candidate free neural voices for the user to listen to, with real timings.
set -uo pipefail
OUT="$HOME/Downloads/drscent-voices"
mkdir -p "$OUT"
AR_TEXT="هلا وسهلا فيك في دكتور سينت 🌸 عندنا مجموعة عودي، عطر عودي للجو ١٠٠ مل بسعر ١٩.٩٥ درهم، ومتوفر حالياً. أي واحد تحب تعرف عنه أكثر؟"
EN_TEXT="Hi there, welcome to Dr. Scent 🌸 We have the Oudy collection - the mini fabric spray is nineteen ninety five dirhams and it's in stock. Which one would you like to know more about?"

gen() { # voice text file label
  local voice="$1" text="$2" file="$3" label="$4"
  local mp3="$OUT/$file.mp3"
  local t0=$(python3 -c 'import time;print(time.time())')
  python3 -m edge_tts --voice "$voice" --rate=+4% --text "$text" --write-media "$mp3" >/dev/null 2>&1
  local t1=$(python3 -c 'import time;print(time.time())')
  if [ -s "$mp3" ]; then
    local dur=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$mp3" 2>/dev/null)
    python3 -c "print(f'  $label ($voice): {$t1-$t0:.2f}s for {float('$dur'):.1f}s audio')"
  else
    echo "  $label ($voice): FAILED"
  fi
}

echo "=== Arabic candidates ==="
gen "ar-AE-FatimaNeural"        "$AR_TEXT" "ar-AE-fatima"        "UAE"
gen "ar-SA-ZariyahNeural"       "$AR_TEXT" "ar-SA-zariyah"       "Saudi"
gen "ar-EG-SalmaNeural"         "$AR_TEXT" "ar-EG-salma"         "Egypt"

echo "=== English candidates ==="
gen "en-US-AvaMultilingualNeural" "$EN_TEXT" "en-US-ava"        "US multilingual"
gen "en-GB-SoniaNeural"           "$EN_TEXT" "en-GB-sonia"      "UK"

echo "=== conversion to WhatsApp voice format (ogg/opus) ==="
for f in "$OUT"/*.mp3; do
  ffmpeg -hide_banner -loglevel error -y -i "$f" -c:a libopus -b:a 32k -ar 48000 -ac 1 "${f%.mp3}.ogg"
done
ls -lh "$OUT" | awk 'NR>1 {print "  ", $5, $9}'

cat > "$OUT/index.html" <<'HTML'
<!doctype html><meta charset="utf-8"><title>Dr. Scent — voice candidates</title>
<style>
 body{background:#0b0d10;color:#e6e9ef;font:15px/1.6 -apple-system,Segoe UI,sans-serif;padding:28px}
 h1{font-size:18px} .row{background:#14181d;border:1px solid #232a33;border-radius:12px;padding:14px 16px;margin:10px 0}
 b{display:block;margin-bottom:6px} audio{width:100%;margin-top:6px}
</style>
<h1>Pick the voice for the WhatsApp agent</h1>
<div id="rows"></div>
<script>
const items=[["ar-AE-fatima","Arabic — UAE female (Fatima)"],["ar-SA-zariyah","Arabic — Saudi female (Zariyah)"],
["ar-EG-salma","Arabic — Egyptian female (Salma)"],["en-US-ava","English — US female (Ava, expressive)"],
["en-GB-sonia","English — UK female (Sonia)"]];
document.getElementById('rows').innerHTML=items.map(([f,label])=>
 `<div class="row"><b>${label}</b><audio controls preload="none" src="${f}.ogg"></audio></div>`).join('');
</script>
HTML
echo "player: $OUT/index.html"
