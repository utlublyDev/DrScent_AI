import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizePhone, isPrivacyIdentifier } from './phone';

test('normalizes international formats', () => {
  for (const raw of ['+971525735310', '00971525735310', '971525735310', '971525735310@c.us', '+971 52 573 5310']) {
    const n = normalizePhone(raw);
    assert.ok(n, `expected ${raw} to normalize`);
    assert.equal(n.e164, '+971525735310');
    assert.equal(n.digits, '971525735310');
    assert.equal(n.chatId, '971525735310@c.us');
  }
});

test('normalizes national form to the default country code', () => {
  const n = normalizePhone('0525735310');
  assert.ok(n);
  assert.equal(n.e164, '+971525735310');
});

test('rejects privacy identifiers - they are not phone numbers', () => {
  assert.equal(normalizePhone('123456789012345@lid'), null);
  assert.equal(isPrivacyIdentifier('123@lid'), true);
  assert.equal(isPrivacyIdentifier('971525735310@c.us'), false);
});

test('rejects garbage and impossible lengths', () => {
  for (const raw of ['', '   ', 'abc', '12', '+9715257353101234567', null, undefined]) {
    assert.equal(normalizePhone(raw), null, `expected ${String(raw)} to be rejected`);
  }
});

test('does not double-prefix an already international number', () => {
  const n = normalizePhone('+12025550123');
  assert.ok(n);
  assert.equal(n.e164, '+12025550123');
});
