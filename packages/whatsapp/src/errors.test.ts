import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyWhatsAppRestriction, isRestrictionCode } from './errors';

test('error 463 (reachout timelock) is classified as TIMELOCK_463', () => {
  for (const text of [
    'WAHA POST /api/sendText -> 500: server returned error 463',
    'NackCallerReachoutTimelocked',
    'Reachout Timelock is active',
    'reachoutTimelock: isActive=true',
  ]) {
    assert.equal(classifyWhatsAppRestriction(text), 'TIMELOCK_463', text);
  }
});

test('error 475 (message capping) is classified as CAPPING_475', () => {
  for (const text of [
    'WAHA POST /api/sendText -> 500: server returned error 475',
    'message capping reached',
    'cappingStatus: CAPPED',
  ]) {
    assert.equal(classifyWhatsAppRestriction(text), 'CAPPING_475', text);
  }
});

test('capping warnings are classified as ACCOUNT_WARNING', () => {
  assert.equal(classifyWhatsAppRestriction('cappingStatus: FIRST_WARNING'), 'ACCOUNT_WARNING');
  assert.equal(classifyWhatsAppRestriction('{"cappingStatus":"SECOND_WARNING"}'), 'ACCOUNT_WARNING');
});

test('ordinary provider errors are not restrictions', () => {
  for (const text of [
    '',
    null,
    'No LID for user',
    'WAHA POST /api/sendText -> 500: Internal Server Error',
    'session not found',
    'phone number 971501234567 not registered',
  ]) {
    assert.equal(classifyWhatsAppRestriction(text), null, String(text));
  }
});

test('isRestrictionCode guards the union', () => {
  assert.equal(isRestrictionCode('TIMELOCK_463'), true);
  assert.equal(isRestrictionCode('CAPPING_475'), true);
  assert.equal(isRestrictionCode('PROVIDER_ERROR'), false);
  assert.equal(isRestrictionCode(null), false);
});
