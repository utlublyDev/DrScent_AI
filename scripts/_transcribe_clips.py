#!/usr/bin/env python3
"""Transcribe the rendered voice notes with the app's own whisper server.

If the words at the end of the sentence are missing, the audio was truncated upstream
(Gemini); if they are all there, the problem is only the missing release/tail.
"""
import pathlib
import sys
import urllib.request
import uuid

URL = "http://127.0.0.1:8181/inference"
FILES = sys.argv[1:] or [
    str(pathlib.Path.home() / "Downloads/drscent-voices-gemini" / f)
    for f in ("ar-aoede.ogg", "ar-kore.ogg", "en-aoede.ogg")
]

for path in FILES:
    wav = pathlib.Path("/tmp") / (pathlib.Path(path).stem + ".16k.wav")
    import subprocess
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", path, "-ar", "16000", "-ac", "1",
                    "-c:a", "pcm_s16le", str(wav)], check=True)
    data = wav.read_bytes()
    boundary = uuid.uuid4().hex
    body = b"".join([
        f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{wav.name}\"\r\n"
        f"Content-Type: audio/wav\r\n\r\n".encode(), data, b"\r\n",
        f"--{boundary}\r\nContent-Disposition: form-data; name=\"response_format\"\r\n\r\njson\r\n".encode(),
        f"--{boundary}\r\nContent-Disposition: form-data; name=\"language\"\r\n\r\nauto\r\n".encode(),
        f"--{boundary}--\r\n".encode(),
    ])
    req = urllib.request.Request(URL, data=body, headers={
        "content-type": f"multipart/form-data; boundary={boundary}"})
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            import json
            text = json.load(r).get("text", "").strip()
        print(f"\n{pathlib.Path(path).name}:\n  {text}")
    except Exception as e:  # noqa: BLE001
        print(f"\n{pathlib.Path(path).name}: whisper failed: {e}")
