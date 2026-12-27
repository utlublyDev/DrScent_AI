#!/usr/bin/env python3
"""Diagnose Gemini TTS endings across models.

For each TTS model the key can see: send the exact agent sentence, then report what actually
matters for a voice note - finishReason, how many audio parts came back, total duration, and
whether the final syllable runs into full scale (clipping) or decays. Keeps the audio so the
best one can be adopted.
"""
import base64
import json
import pathlib
import subprocess
import urllib.error
import urllib.request

KEY = (pathlib.Path.home() / ".config/drscent/google-ai.key").read_text().strip()
OUT = pathlib.Path.home() / "Downloads" / "drscent-tts-diag"
MODELS = [
    "gemini-3.8-flash-tts",
    "gemini-3.8-flash-lite-tts",
    "gemini-3.1-flash-tts-preview",
    "gemini-2.5-flash-preview-tts",
    "gemini-2.5-pro-preview-tts",
]
VOICE = "Aoede"
TEXT = ("هلا وسهلا فيك في دكتور سينت. عندنا عطر عودي للجو مية مل "
        "بسعر تسعتعشر درهم وخمسة وتسعين فلس، ومتوفر حالياً. "
        "تحب أقول لك أكثر عن مجموعة عودي؟")


def call(model):
    body = {
        "contents": [{"parts": [{"text": TEXT}]}],
        "generationConfig": {
            "responseModalities": ["AUDIO"],
            "speechConfig": {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": VOICE}}},
        },
    }
    req = urllib.request.Request(
        f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
        data=json.dumps(body).encode(),
        headers={"x-goog-api-key": KEY, "content-type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            return json.load(r), None
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")
        return None, f"http {e.code}: {detail[:150]}"


def analyse(pcm_bytes, rate, model):
    OUT.mkdir(parents=True, exist_ok=True)
    pcm = OUT / f"{model}.pcm"
    ogg = OUT / f"{model}.ogg"
    pcm.write_bytes(pcm_bytes)
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "s16le", "-ar", str(rate), "-ac", "1",
                    "-i", str(pcm), "-c:a", "libopus", "-b:a", "48k", "-ar", "48000", "-ac", "1",
                    str(ogg)], check=True)
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", str(ogg), "-f", "s16le", "-ac", "1",
                          "-ar", "16000", "-"], capture_output=True, check=True).stdout
    import array
    a = array.array("h")
    a.frombytes(raw[: len(raw) - len(raw) % 2])
    n = len(a)
    peak = max(abs(x) for x in a)
    win = 320

    def rms(i, j):
        seg = a[i:j]
        return (sum(x * x for x in seg) / max(1, len(seg))) ** 0.5

    last20 = rms(max(0, n - win), n) / peak * 100
    prev = [rms(i, i + win) / peak * 100 for i in range(max(0, n - win * 6), max(1, n - win * 3), win)]
    clipped = sum(1 for x in a if abs(x) >= 32767)
    print(f"  dur={n/16000:6.2f}s peak={peak:6d} clipped_samples={clipped:6d} "
          f"final20ms={last20:4.1f}% baseline={sum(prev)/max(1,len(prev)):4.1f}%")
    return og


for model in MODELS:
    d, err = call(model)
    if err:
        print(f"{model:30s} {err}")
        continue
    cand = (d.get("candidates") or [{}])[0]
    finish = cand.get("finishReason")
    parts = [p for p in cand.get("content", {}).get("parts", []) if p.get("inlineData", {}).get("data")]
    if not parts:
        print(f"{model:30s} no audio (finishReason={finish}) {json.dumps(d)[:160]}")
        continue
    mime = parts[0]["inlineData"].get("mimeType", "")
    import re
    rate = int(re.search(r"rate=(\d+)", mime).group(1)) if re.search(r"rate=(\d+)", mime) else 24000
    pcm = b"".join(base64.b64decode(p["inlineData"]["data"]) for p in parts)
    print(f"{model:30s} finishReason={finish} parts={len(parts)} rate={rate} bytes={len(pcm)}")
    analyse(pcm, rate, model)
