#!/usr/bin/env python3
"""Measure how a voice note ends: silence tail, abrupt cut, peak at last sample."""
import array
import pathlib
import subprocess
import sys

files = sys.argv[1:] or [str(pathlib.Path.home() / "Downloads/drscent-voices-gemini" / f) for f in
                         ("ar-aoede.ogg", "en-aoede.ogg")]

for path in files:
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", path, "-f", "s16le", "-ac", "1", "-ar", "16000", "-"],
        capture_output=True, check=True,
    ).stdout
    pcm = array.array("h")
    pcm.frombytes(raw[: len(raw) - len(raw) % 2])
    n = len(pcm)
    if not n:
        print(path, "empty")
        continue
    dur = n / 16000

    def rms(a, b):
        seg = pcm[a:b]
        return (sum(x * x for x in seg) / max(1, len(seg))) ** 0.5

    win = 320  # 20 ms
    peak = max(abs(x) for x in pcm)
    # find the last window that is clearly speech
    last_speech = 0
    for start in range(0, n - win, win):
        if rms(start, start + win) > peak * 0.02:
            last_speech = start + win
    tail_silence = (n - last_speech) / 16000
    last20 = rms(max(0, n - win), n)
    last_sample = abs(pcm[-1])

    print(f"\n{pathlib.Path(path).name}  dur={dur:.2f}s peak={peak}")
    print(f"  last speech ends at      {last_speech / 16000:.2f}s")
    print(f"  trailing silence after   {tail_silence * 1000:.0f} ms")
    print(f"  RMS of final 20 ms       {last20:.0f}  ({last20 / max(peak,1) * 100:.1f}% of peak)")
    print(f"  last sample amplitude    {last_sample} ({last_sample / max(peak,1) * 100:.1f}% of peak)")
    if tail_silence < 0.05 and last20 > peak * 0.15:
        print("  VERDICT: cut off mid-sound - no release, waveform slams into the end")
    elif tail_silence < 0.05:
        print("  VERDICT: ends abruptly but near-silent (tight, no breathing room)")
    else:
        print("  VERDICT: has a natural tail")
