import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPolicyReply } from './prompts';

/**
 * Phase 15: the policy answer quotes the store's real numbers - never "calculated at
 * checkout", never a card/Tabby/Tamara method the region does not have.
 * The values below are the ones seeded into Medusa region metadata
 * (scripts/seed_delivery_policy.mjs) and priced by the paid shipping option.
 */
const uae = {
  market: 'united arab emirates',
  marketName: 'United Arab Emirates',
  options: [
    { name: 'Standard Delivery — UAE', price: 'AED 25.00' },
    { name: 'Free Delivery — UAE', price: 'AED 0.00' },
  ],
  fee: { amount: 25, formatted: 'AED 25.00', currency: 'aed' },
  freeOver: { amount: 250, formatted: 'AED 250.00', currency: 'aed' },
  eta: { minDays: 3, maxDays: 5 },
  cod: { available: true, fee: null },
};

test('delivery EN quotes fee, threshold, ETA and COD in one answer', () => {
  const reply = buildPolicyReply('en', 'delivery', uae);
  assert.match(reply, /Delivery to United Arab Emirates is AED 25\.00, free over AED 250\.00\./);
  assert.match(reply, /arrives in 3–5 business days/);
  assert.match(reply, /Cash on delivery is available\./);
  assert.doesNotMatch(reply, /calculated at checkout/i);
});

test('delivery AR quotes the same numbers, with the market name in Arabic', () => {
  const reply = buildPolicyReply('ar', 'delivery', uae);
  assert.match(reply, /التوصيل إلى الإمارات بـ AED 25\.00/);
  assert.match(reply, /مجاني للطلبات فوق AED 250\.00/);
  assert.match(reply, /من 3 إلى 5 أيام عمل/);
  assert.match(reply, /الدفع عند الاستلام متاح/);
  assert.doesNotMatch(reply, /United Arab Emirates/);
});

test('payment EN names COD and admits card is not enabled (no invented provider)', () => {
  const reply = buildPolicyReply('en', 'payment', { ...uae, methods: ['Cash on delivery'] });
  assert.match(reply, /Payment methods for United Arab Emirates: cash on delivery\./);
  assert.match(reply, /Online card payment is not enabled on the store yet\./);
  assert.doesNotMatch(reply, /tabby|tamara|visa|mastercard/i);
});

test('payment AR says card is not enabled yet', () => {
  const reply = buildPolicyReply('ar', 'payment', { ...uae, methods: ['Cash on delivery'] });
  assert.match(reply, /الدفع عند الاستلام/);
  assert.match(reply, /البطاقة غير مفعّل حالياً/);
});

test('a configured COD fee is quoted, not hidden', () => {
  const reply = buildPolicyReply('en', 'payment', {
    ...uae,
    methods: ['Cash on delivery'],
    cod: { available: true, fee: { amount: 5, formatted: 'AED 5.00' } },
  });
  assert.match(reply, /cash-on-delivery fee is AED 5\.00/);
});

test('when the region enables an online provider it is named and the card line disappears', () => {
  const reply = buildPolicyReply('en', 'payment', {
    ...uae,
    methods: ['Cash on delivery', 'pp_stripe_stripe'],
  });
  assert.match(reply, /cash on delivery, pp_stripe_stripe/);
  assert.doesNotMatch(reply, /not enabled/);
});

test('COD switched off is stated, not silently dropped', () => {
  const reply = buildPolicyReply('en', 'delivery', {
    ...uae,
    cod: { available: false, fee: null },
  });
  assert.match(reply, /Cash on delivery is not available for this market\./);
});

test('a market with no numbers and no options asks which city instead of guessing', () => {
  const reply = buildPolicyReply('en', 'delivery', { market: null, options: [] });
  assert.match(reply, /Which city are you ordering to\?/);
});

test('returns still routes to the order-specific question (no invented policy)', () => {
  const reply = buildPolicyReply('en', 'returns', { market: 'ae', options: [] });
  assert.match(reply, /Returns and exchanges depend on the order itself/);
});
