#!/usr/bin/env python3
"""Print the energy envelope of the last N ms, 20 ms per step, so the ending is visible as numbers."""
import array
import pathlib
import subprocess
import sys

path = sys.argv[1]
back = float(sys.argv[2]) if len(sys.argv) > 2 else 0.8
raw = subprocess.run(
    ["ffmpeg", "-v", "error", "-i", path, "-f", "s16le", "-ac", "1", "-ar", "16000", "-"],
    capture_output=True, check=True).stdout
pcm = array.array("h")
pcm.frombytes(raw[: len(raw) - len(raw) % 2])
n = len(pcm)
peak = max(abs(x) for x in pcm)
start = max(0, n - int(back * 16000))
print(f"{pathlib.Path(path).name}  dur={n/16000:.2f}s peak={peak}  (last {back:.2f}s, 20 ms steps)")
row = []
for i in range(start, n, 320):
    seg = pcm[i:i + 320]
    if not seg:
        break
    rms = (sum(x * x for x in seg) / len(seg)) ** 0.5
    row.append((i / 16000, rms / peak * 100))
for t, pct in row:
    bar = "#" * int(pct / 2)
    print(f"  {t:6.2f}s {pct:5.1f}% {bar}")
