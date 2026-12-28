import test from 'node:test';
import assert from 'node:assert/strict';
import { correctQueryTypos, entityTokensForLocale, latinTokens } from './knowledge-query';

test('fixes the spec-word typos WhatsApp shoppers type', () => {
  assert.equal(correctQueryTypos('dr big covrage'), 'dr big coverage');
  assert.equal(correctQueryTypos('warrenty?'), 'warranty?');
  assert.equal(correctQueryTypos('warrnty length'), 'warranty length');
  assert.equal(correctQueryTypos('how much refil'), 'how much refill');
  assert.equal(correctQueryTypos('dimention of dr mini'), 'dimensions of dr mini');
  assert.equal(correctQueryTypos('capcity ml'), 'capacity ml');
  assert.equal(correctQueryTypos('does it work on 220v voltge'), 'does it work on 220v voltage');
});

test('leaves correct queries and Arabic untouched', () => {
  for (const q of [
    'How many square meters does the DR BIG diffuser cover?',
    'كم متر مربع يغطي جهاز DR BIG؟',
    'what are the scent notes in the orchid fabric spray',
    'how long does the battery last',
  ]) {
    assert.equal(correctQueryTypos(q), q);
  }
});

test('Arabic tokens are exempt from the English-corpus unknown-entity gate', () => {
  const tokens = ['اعبي', 'الزيت', 'refill', 'oil'];
  assert.deepEqual(entityTokensForLocale(tokens, 'en'), ['refill', 'oil']);
  assert.deepEqual(entityTokensForLocale(tokens, 'ar'), tokens);
});

test('latinTokens keeps only usable latin tokens for the EN fallback query', () => {
  assert.deepEqual(latinTokens('كيف اعبي الزيت refill DR BIG'), ['refill', 'DR', 'BIG']);
});
