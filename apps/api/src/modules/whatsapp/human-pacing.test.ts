import test from 'node:test';
import assert from 'node:assert/strict';
import { remainingTypingMs, typingDelayMs, type TypingDelayOptions } from './human-pacing';

const OPTS: TypingDelayOptions = { minMs: 800, maxMs: 7000, charsPerSecond: 20, jitter: 0.25 };

test('longer replies take longer to "type"', () => {
  const short = typingDelayMs('hi', OPTS, () => 0.5);
  const medium = typingDelayMs('x'.repeat(60), OPTS, () => 0.5);
  const long = typingDelayMs('x'.repeat(120), OPTS, () => 0.5);
  assert.equal(short, 800); // clamped to the floor
  assert.equal(medium, 3000);
  assert.equal(long, 6000);
});

test('very long replies are capped by maxMs', () => {
  assert.equal(typingDelayMs('x'.repeat(5000), OPTS, () => 0.5), 7000);
});

test('delay is randomized by the jitter band (no fixed interval)', () => {
  const low = typingDelayMs('x'.repeat(60), OPTS, () => 0);
  const mid = typingDelayMs('x'.repeat(60), OPTS, () => 0.5);
  const high = typingDelayMs('x'.repeat(60), OPTS, () => 1);
  assert.equal(low, 2250);
  assert.equal(mid, 3000);
  assert.equal(high, 3750);
  assert.notEqual(low, high);
});

test('Arabic text is measured in characters, not bytes', () => {
  const arabic = 'مرحبا بك كيف أقدر أساعدك اليوم';
  assert.equal(typingDelayMs(arabic, OPTS, () => 0.5), typingDelayMs('x'.repeat([...arabic].length), OPTS, () => 0.5));
});

test('composing time already spent is subtracted from the pause', () => {
  assert.equal(remainingTypingMs(3000, 0), 3000);
  assert.equal(remainingTypingMs(3000, 1200), 1800);
  assert.equal(remainingTypingMs(3000, 3000), 0);
  assert.equal(remainingTypingMs(3000, 9000), 0);
});
