#!/usr/bin/env python3
"""Finds emoji characters anywhere in the TypeScript sources."""
import pathlib
import re

PAT = re.compile('[\U0001F300-\U0001FAFF\u2600-\u27BF\uFE0F\u2B00-\u2BFF]')

for root in ('packages', 'apps'):
    for path in pathlib.Path(root).rglob('*.ts'):
        if 'node_modules' in path.parts or 'dist' in path.parts:
            continue
        try:
            lines = path.read_text(encoding='utf-8').splitlines()
        except Exception:
            continue
        for number, line in enumerate(lines, 1):
            if PAT.search(line):
                print(f'{path}:{number}: {line.strip()[:110]}')
