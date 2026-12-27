#!/usr/bin/env python3
"""Render the Dr. Scent agent's real reply line in every female Gemini TTS voice.

The API key is read from ~/.config/drscent/google-ai.key — never from argv,
never printed, never placed in a URL.
"""
import base64
import json
import pathlib
import subprocess
import sys
import time
import urllib.error
import urllib.request

KEYFILE = pathlib.Path.home() / ".config" / "drscent" / "google-ai.key"
OUT = pathlib.Path.home() / "Downloads" / "drscent-voices-gemini"
MODEL = sys.argv[1] if len(sys.argv) > 1 else "gemini-3.8-flash-tts"

AR = ("هلا وسهلا فيك في دكتور سينت. عندنا عطر عودي للجو مية مل "
      "بسعر تسعتعشر درهم وخمسة وتسعين فلس، ومتوفر حالياً. "
      "تحب أقول لك أكثر عن مجموعة عودي؟")
EN = ("Hi there, welcome to Dr. Scent. The Oudy mini fabric spray is nineteen "
      "ninety five dirhams and it is in stock right now. "
      "Would you like to hear more about the collection?")

# Female-leaning prebuilt Gemini voices.
VOICES = [
    ("Aoede", "breezy"),
    ("Kore", "firm"),
    ("Leda", "youthful"),
    ("Zephyr", "bright"),
    ("Callirrhoe", "easy-going"),
    ("Autonoe", "bright"),
    ("Despina", "smooth"),
    ("Erinome", "clear"),
    ("Laomedeia", "upbeat"),
    ("Achernar", "soft"),
    ("Vindemiatrix", "gentle"),
    ("Sulafat", "warm"),
]


EN_VOICES = {"Aoede", "Kore", "Leda"}


def synth(voice: str, text: str, out_pcm: pathlib.Path, key: str) -> str:
    body = {
        "contents": [{"parts": [{"text": text}]}],
        "generationConfig": {
            "responseModalities": ["AUDIO"],
            "speechConfig": {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": voice}}},
        },
    }
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{MODEL}:generateContent"
    req = urllib.request.Request(
        url,
        data=json.dumps(body).encode(),
        headers={"x-goog-api-key": key, "content-type": "application/json"},
    )
    for attempt in range(4):
        try:
            with urllib.request.urlopen(req, timeout=90) as r:
                d = json.load(r)
            parts = d["candidates"][0]["content"]["parts"]
            inline = next(p["inlineData"] for p in parts if "inlineData" in p)
            out_pcm.write_bytes(base64.b64decode(inline["data"]))
            return "ok"
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "replace")[:200]
            if e.code in (429, 500, 503) and attempt < 3:
                time.sleep(6 * (attempt + 1))
                continue
            return f"http {e.code}: {detail}"
        except Exception as e:  # noqa: BLE001
            if attempt < 3:
                time.sleep(4)
                continue
            return f"fail: {e}"
    return "fail"


def _dur(path: pathlib.Path) -> float:
    probe = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration",
         "-of", "default=nw=1:nk=1", str(path)],
        capture_output=True, text=True, check=False,
    )
    try:
        return float(probe.stdout.strip())
    except ValueError:
        return 0.0


def to_ogg(pcm: pathlib.Path, ogg: pathlib.Path) -> float:
    subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
         "-f", "s16le", "-ar", "24000", "-ac", "1", "-i", str(pcm),
         "-c:a", "libopus", "-b:a", "32k", "-ar", "48000", "-ac", "1", str(ogg)],
        check=True,
    )
    return _dur(ogg)


def main() -> int:
    html_only = "--html-only" in sys.argv
    if not KEYFILE.is_file():
        print(f"missing key file: {KEYFILE}")
        return 1
    key = KEYFILE.read_text().strip() if not html_only else ""
    OUT.mkdir(parents=True, exist_ok=True)

    rows, made = [], 0
    for idx, (voice, style) in enumerate(VOICES, start=1):
        slug = voice.lower()
        for lang, text in (("ar", AR), ("en", EN)):
            pcm = OUT / f"{lang}-{slug}.pcm"
            ogg = OUT / f"{lang}-{slug}.ogg"
            if lang == "en" and voice not in EN_VOICES:
                continue
            if ogg.exists() and ogg.stat().st_size > 2000:
                rows.append((idx, lang, voice, style, ogg.name, _dur(ogg)))
                made += 1
                print(f"{idx:2d} {lang} {voice:14s} cached")
                continue
            if html_only:
                print(f"{idx:2d} {lang} {voice:14s} missing (not rendered yet)")
                continue
            res = synth(voice, text, pcm, key)
            if res != "ok":
                print(f"{idx:2d} {lang} {voice:14s} {res}")
                continue
            dur = to_ogg(pcm, ogg)
            pcm.unlink(missing_ok=True)
            made += 1
            rows.append((idx, lang, voice, style, ogg.name, dur))
            print(f"{idx:2d} {lang} {voice:14s} ok  {dur:5.1f}s")

    rows.sort(key=lambda r: (r[0], r[1] != "ar"))
    html = ["<!doctype html><meta charset='utf-8'>",
            "<title>Dr. Scent - Gemini voices</title>",
            "<style>",
            "body{background:#0b0d10;color:#e6e9ef;font:15px/1.6 -apple-system,sans-serif;"
            "padding:26px;max-width:760px;margin:auto}",
            "h1{font-size:18px;margin:0 0 4px}",
            "p.note{color:#8b95a5;font-size:13px;margin:0 0 18px}",
            "h2{font-size:13px;color:#8b95a5;margin:22px 0 6px;font-weight:600;"
            "text-transform:uppercase;letter-spacing:.06em}",
            ".row{background:#14181d;border:1px solid #232a33;border-radius:12px;"
            "padding:12px 14px;margin:9px 0}",
            "b{display:block;margin-bottom:6px;font-size:14px}",
            "i{color:#8b95a5;font-style:normal;font-size:12px}",
            "audio{width:100%}",
            "</style>",
            f"<h1>Gemini TTS - {MODEL}</h1>",
            "<p class='note'>Same real agent sentence in each voice. "
            "Pick one for Arabic, tell me the number.</p>"]

    for lang, label in (("ar", "Arabic"), ("en", "English")):
        html.append(f"<h2>{label}</h2>")
        for idx, lg, voice, style, name, dur in rows:
            if lg != lang:
                continue
            html.append(
                f"<div class='row'><b>{idx}. {voice} <i>({style}, {dur:.0f}s)</i></b>"
                f"<audio controls preload='none' src='{name}'></audio></div>"
            )

    (OUT / "index.html").write_text("\n".join(html), encoding="utf-8")
    print(f"\nrendered {made} clips -> {OUT}/index.html")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
