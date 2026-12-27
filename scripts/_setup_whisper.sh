#!/usr/bin/env bash
# Downloads the Whisper model once and transcribes the voice note that is already on disk.
set -euo pipefail
MODEL_DIR="$HOME/.config/drscent/models"
mkdir -p "$MODEL_DIR"
MODEL="$MODEL_DIR/ggml-small.bin"

if [ ! -s "$MODEL" ]; then
  echo "downloading ggml-small (466 MB)..."
  curl -L --fail --progress-bar "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin" -o "$MODEL.part"
  mv "$MODEL.part" "$MODEL"
fi
ls -lh "$MODEL" | awk '{print "model:", $5, $9}'

SRC="$HOME/waha-stack/waha/media/session_01mavjsaqakqpg0sfbthhxe4vf/3AD0C8A6AB0ED71AD65D.oga"
TMP=$(mktemp -d)
ffmpeg -hide_banner -loglevel error -y -i "$SRC" -ar 16000 -ac 1 -c:a pcm_s16le "$TMP/in.wav"
echo "audio: $(ffprobe -v error -show_entries format=duration -of csv=p=0 "$TMP/in.wav") s"

START=$(python3 -c 'import time;print(time.time())')
/opt/homebrew/bin/whisper-cli -m "$MODEL" -f "$TMP/in.wav" -l auto -nt -np 2>/dev/null > "$TMP/out.txt" || true
END=$(python3 -c 'import time;print(time.time())')

echo "--- transcript ---"
cat "$TMP/out.txt" | sed 's/^[[:space:]]*//' | grep -v '^$' | head -5
python3 -c "print(f'whisper wall time: {$END-$START:.2f}s')"
rm -rf "$TMP"
