#!/usr/bin/env python3
"""Compare how Gemini TTS models END an utterance, and whether the closing text changes it.

Prints an ASCII envelope of the final 400 ms plus the numbers that matter:
final 20 ms RMS vs the sentence baseline (a good ending decays to near zero).
"""
import array
import base64
import json
import pathlib
import re
import subprocess
import sys
import urllib.error
import urllib.request

KEY = (pathlib.Path.home() / ".config/drscent/google-ai.key").read_text().strip()
OUT = pathlib.Path.home() / "Downloads" / "drscent-tts-diag"
BASE = ("هلا وسهلا فيك في دكتور سينت. عندنا عطر عودي للجو مية مل "
        "بسعر تسعتعشر درهم وخمسة وتسعين فلس، ومتوفر حالياً. "
        "تحب أقول لك أكثر عن مجموعة عودي")


def tts(model, text, voice="Aoede"):
    body = {"contents": [{"parts": [{"text": text}]}],
            "generationConfig": {"responseModalities": ["AUDIO"],
                                 "speechConfig": {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": voice}}}}}
    req = urllib.request.Request(
        f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
        data=json.dumps(body).encode(),
        headers={"x-goog-api-key": KEY, "content-type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            return json.load(r), None
    except urllib.error.HTTPError as e:
        return None, f"http {e.code}: {e.read().decode('utf-8', 'replace')[:120]}"


def report(tag, model, pcm, rate, finish, parts):
    OUT.mkdir(parents=True, exist_ok=True)
    pcm_path = OUT / f"{tag}.pcm"
    ogg = OUT / f"{tag}.ogg"
    pcm_path.write_bytes(pcm)
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "s16le", "-ar", str(rate), "-ac", "1",
                    "-i", str(pcm_path), "-c:a", "libopus", "-b:a", "48k", "-ar", "48000",
                    "-ac", "1", str(ogg)], check=True)
    pcm_path.unlink(missing_ok=True)
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", str(ogg), "-f", "s16le", "-ac", "1",
                          "-ar", "16000", "-"], capture_output=True, check=True).stdout
    a = array.array("h")
    a.frombytes(raw[: len(raw) - len(raw) % 2])
    n = len(a)
    peak = max(abs(x) for x in a) or 1
    win = 320  # 20 ms

    def pct(i, j):
        seg = a[i:j]
        return (sum(x * x for x in seg) / max(1, len(seg))) ** 0.5 / peak * 100

    base = sum(pct(i, i + win) for i in range(max(0, n - win * 40), max(1, n - win * 20), win)) / 20
    tail = [pct(i, i + win) for i in range(max(0, n - win * 20), n, win)]
    print(f"\n{tag:28s} {model:28s} finish={finish} parts={parts} dur={n/16000:.2f}s peak={peak}")
    print(f"  baseline {base:4.1f}%   end-of-file {tail[-1]:4.1f}%   "
          f"ratio {tail[-1]/max(base,0.1):4.2f}x")
    print("  last 400 ms: " + " ".join(f"{v:.0f}" for v in tail[-20:]))


CASES = [
    ("3.1-preview-qmark",   "gemini-3.1-flash-tts-preview", BASE + "؟"),
    ("2.5-flash-qmark",     "gemini-2.5-flash-preview-tts",  BASE + "؟"),
    ("lite-period",         "gemini-3.8-flash-lite-tts",     BASE + "."),
]

for tag, model, text in CASES:
    data, err = tts(model, text)
    if err:
        print(f"\n{tag:28s} {model:28s} {err}")
        continue
    cand = (data.get("candidates") or [{}])[0]
    parts = [p for p in cand.get("content", {}).get("parts", []) if p.get("inlineData", {}).get("data")]
    if not parts:
        print(f"\n{tag:28s} {model:28s} no audio")
        continue
    mime = parts[0]["inlineData"].get("mimeType", "")
    m = re.search(r"rate=(\d+)", mime)
    rate = int(m.group(1)) if m else 24000
    pcm = b"".join(base64.b64decode(p["inlineData"]["data"]) for p in parts)
    report(tag, model, pcm, rate, cand.get("finishReason"), len(parts))
