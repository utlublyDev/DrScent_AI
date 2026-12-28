import test from 'node:test';
import assert from 'node:assert/strict';
import { isNoLidUserError, normalizeChatId, resolveOutboundAddress } from './outbound-address';

test('normalizeChatId keeps an @lid address as @lid (never rewrites it to @c.us)', () => {
  assert.equal(normalizeChatId('16347299840037@lid'), '16347299840037@lid');
  assert.equal(normalizeChatId(' 16347299840037@LID '), '16347299840037@lid');
});

test('normalizeChatId still accepts phone formats', () => {
  assert.equal(normalizeChatId('+971 52 573 5310'), '971525735310@c.us');
  assert.equal(normalizeChatId('971525735310@c.us'), '971525735310@c.us');
  assert.equal(normalizeChatId('971525735310@s.whatsapp.net'), '971525735310@c.us');
  assert.equal(normalizeChatId('123'), null);
  assert.equal(normalizeChatId(''), null);
});

test('reply goes to the exact @lid the customer wrote from, phone is only a fallback', () => {
  const address = resolveOutboundAddress({
    identityKey: '971525735310',
    waIdentity: '16347299840037@lid',
  });
  assert.deepEqual(address, { chatId: '16347299840037@lid', fallbackChatId: '971525735310@c.us' });
});

test('a phone-only conversation replies to its phone without a fallback', () => {
  const address = resolveOutboundAddress({ identityKey: '971525735310', waIdentity: '971525735310@c.us' });
  assert.deepEqual(address, { chatId: '971525735310@c.us', fallbackChatId: null });
});

test('a LID customer (identityKey lid:<digits>) addresses the LID, not a fake phone', () => {
  const address = resolveOutboundAddress({ identityKey: 'lid:16347299840037', waIdentity: '16347299840037@lid' });
  assert.deepEqual(address, { chatId: '16347299840037@lid', fallbackChatId: null });
});

test('a LID identityKey without a stored chat id still yields the @lid address', () => {
  const address = resolveOutboundAddress({ identityKey: 'lid:16347299840037', waIdentity: null });
  assert.deepEqual(address, { chatId: '16347299840037@lid', fallbackChatId: null });
});

test('an unusable customer has no address', () => {
  assert.equal(resolveOutboundAddress({ identityKey: 'web:abc', waIdentity: null }), null);
  assert.equal(resolveOutboundAddress({ identityKey: '', waIdentity: 'not-an-id' }), null);
});

test('isNoLidUserError recognises the measured WAHA refusal only', () => {
  assert.equal(
    isNoLidUserError(new Error('WAHA POST /api/sendText -> 500: No LID for user')),
    true,
  );
  assert.equal(isNoLidUserError(new Error('WAHA POST /api/sendText -> 500: something else')), false);
  assert.equal(isNoLidUserError('no lid for user'), true);
  assert.equal(isNoLidUserError(null), false);
});
