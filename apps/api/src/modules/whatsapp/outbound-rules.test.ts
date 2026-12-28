import test from 'node:test';
import assert from 'node:assert/strict';
import { hourBucket, isQuietHour, localHour, minuteBucket, throttledLimit } from './outbound-rules';

test('quiet hours wrap midnight in the tenant timezone (Asia/Dubai, 23 -> 7)', () => {
  // 2026-12-28 21:30 UTC = 2026-12-29 01:30 Dubai (+04)
  const lateNight = new Date('2026-12-28T21:30:00Z');
  assert.equal(localHour(lateNight, 'Asia/Dubai'), 1);
  assert.equal(isQuietHour(lateNight, 'Asia/Dubai', 23, 7), true);

  // 14:00 UTC = 18:00 Dubai - daytime, not quiet
  const afternoon = new Date('2026-12-28T14:00:00Z');
  assert.equal(localHour(afternoon, 'Asia/Dubai'), 18);
  assert.equal(isQuietHour(afternoon, 'Asia/Dubai', 23, 7), false);
});

test('quiet hours boundaries are inclusive at start, exclusive at end', () => {
  // 19:00 UTC = 23:00 Dubai
  assert.equal(isQuietHour(new Date('2026-12-28T19:00:00Z'), 'Asia/Dubai', 23, 7), true);
  // 02:59 UTC = 06:59 Dubai
  assert.equal(isQuietHour(new Date('2026-12-28T02:59:00Z'), 'Asia/Dubai', 23, 7), true);
  // 03:00 UTC = 07:00 Dubai
  assert.equal(isQuietHour(new Date('2026-12-28T03:00:00Z'), 'Asia/Dubai', 23, 7), false);
});

test('a same-day window (13 -> 15) works and start === end disables it', () => {
  assert.equal(isQuietHour(new Date('2026-12-28T10:00:00Z'), 'Asia/Dubai', 13, 15), true); // 14:00 Dubai
  assert.equal(isQuietHour(new Date('2026-12-28T10:00:00Z'), 'Asia/Dubai', 9, 9), false);
});

test('capping warnings throttle the caps pre-emptively', () => {
  assert.equal(throttledLimit(6, null), 6);
  assert.equal(throttledLimit(6, 'FIRST_WARNING'), 4);
  assert.equal(throttledLimit(6, 'SECOND_WARNING'), 3);
  assert.equal(throttledLimit(10, 'FIRST_WARNING'), 7);
  assert.equal(throttledLimit(1, 'SECOND_WARNING'), 1); // never zero
});

test('window buckets are stable within a minute/hour', () => {
  const a = new Date('2026-12-28T10:00:05Z');
  const b = new Date('2026-12-28T10:00:55Z');
  assert.equal(minuteBucket(a), minuteBucket(b));
  assert.equal(hourBucket(a), hourBucket(new Date('2026-12-28T10:59:59Z')));
  assert.notEqual(hourBucket(a), hourBucket(new Date('2026-12-28T11:00:00Z')));
});
