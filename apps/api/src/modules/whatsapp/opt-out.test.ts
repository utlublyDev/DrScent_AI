import test from 'node:test';
import assert from 'node:assert/strict';
import { isOptOutMessage, normalizeKeyword } from './opt-out';

test('explicit STOP / unsubscribe commands are detected', () => {
  for (const text of ['STOP', 'stop', '  Stop! ', '🛑 STOP', 'unsubscribe', 'opt out', 'OPT-OUT', 'cancel']) {
    assert.equal(isOptOutMessage(text), true, `expected ${JSON.stringify(text)} to be an opt-out`);
  }
});

test('Arabic opt-out commands are detected across alef/diacritic spellings', () => {
  for (const text of ['إيقاف', 'ايقاف', 'أوقف', 'إلغاء الاشتراك', 'الغاء الاشتراك', 'ايقاف الرسائل', 'إيقاف الرسائل', 'لا تراسلني']) {
    assert.equal(isOptOutMessage(text), true, `expected ${JSON.stringify(text)} to be an opt-out`);
  }
});

test('a sentence that merely contains "stop" is NOT an opt-out', () => {
  for (const text of [
    'how do I stop the diffuser from leaking?',
    'stop the diffuser leaking',
    'where can I stop by your store?',
    'my order never arrived and I want to know why',
    'أريد أن أعرف كيف أوقف تسرب الجهاز',
  ]) {
    assert.equal(isOptOutMessage(text), false, `expected ${JSON.stringify(text)} NOT to be an opt-out`);
  }
});

test('multi-word opt-out phrases are detected', () => {
  assert.equal(isOptOutMessage('stop sending me messages'), true);
  assert.equal(isOptOutMessage('STOP all messages'), true);
  assert.equal(isOptOutMessage('unsubscribe me'), true);
});

test('null/empty text is not an opt-out', () => {
  assert.equal(isOptOutMessage(null), false);
  assert.equal(isOptOutMessage(''), false);
  assert.equal(isOptOutMessage('   '), false);
});

test('normalizeKeyword unifies Arabic spelling', () => {
  assert.equal(normalizeKeyword('إِيْقَافْ!'), 'ايقاف');
  assert.equal(normalizeKeyword('  STOP.  '), 'stop');
});
