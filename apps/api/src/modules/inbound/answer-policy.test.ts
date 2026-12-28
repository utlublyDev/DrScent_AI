import test from 'node:test';
import assert from 'node:assert/strict';
import { mayAiAnswer } from './answer-policy';

test('the AI answers normal open threads on both channels', () => {
  for (const status of ['NEW', 'AI_ACTIVE', 'WAITING_FOR_CUSTOMER']) {
    assert.equal(mayAiAnswer(status, false), true, status);
    assert.equal(mayAiAnswer(status, true), true, status);
  }
});

test('a WAITING_FOR_HUMAN thread with no human in it is still answered', () => {
  assert.equal(mayAiAnswer('WAITING_FOR_HUMAN', false), true);
});

test('once a human has written in the thread the AI stays out', () => {
  assert.equal(mayAiAnswer('WAITING_FOR_HUMAN', true), false);
  assert.equal(mayAiAnswer('HUMAN_ACTIVE', false), false);
  assert.equal(mayAiAnswer('HUMAN_ACTIVE', true), false);
});

test('closed threads are never answered', () => {
  assert.equal(mayAiAnswer('RESOLVED', false), false);
  assert.equal(mayAiAnswer('CLOSED', false), false);
});
