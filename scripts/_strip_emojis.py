#!/usr/bin/env python3
"""Strips emoji from the canned reply strings, so nothing reaches the customer (or the voice
engine) that could be read aloud as a word."""
import pathlib
import re

EMOJI = re.compile('[\U0001F300-\U0001FAFF\u2600-\u27BF\uFE0F\u2B00-\u2BFF]')

targets = [
    pathlib.Path('packages/ai/src/agent/prompts.ts'),
    pathlib.Path('apps/api/src/modules/verification/otp-replies.ts'),
]

for path in targets:
    text = path.read_text(encoding='utf-8')
    before = len(EMOJI.findall(text))
    # "text 🙏 more" -> "text more": drop the emoji and one adjacent space
    cleaned = re.sub(r'\s*' + EMOJI.pattern + r'\s*', ' ', text)
    cleaned = re.sub(r'[ \t]{2,}', ' ', cleaned)
    cleaned = re.sub(r'[ \t]+([،,.!?])', r'\1', cleaned)
    if before:
        path.write_text(cleaned, encoding='utf-8')
    print(f'{path}: removed {before} emoji')
