import assert from 'node:assert/strict';
import test from 'node:test';
import {
  detectLanguageFromText,
  findLanguageViolations,
  languageName,
  normalizeLanguageCode,
  scriptFamily,
} from './language';
import { buildAnswerPromptWithFacts, buildSystemPrompt } from './prompts';
import type { AgentRequest, Classification } from './agent-state';

/**
 * Reply-language discipline: the reply must be written entirely in the language of the
 * customer's last message - product names, statuses, currency and brand included.
 */

test('script of the customer message is detected deterministically', () => {
  assert.equal(scriptFamily('وين طلبي؟'), 'arabic');
  assert.equal(scriptFamily('Where is my order?'), 'latin');
  assert.equal(scriptFamily('Где мой заказ?'), 'cyrillic');
  assert.equal(detectLanguageFromText('وين طلبي؟'), 'ar');
  assert.equal(detectLanguageFromText('Where is my order?'), 'en');
  assert.equal(detectLanguageFromText('Где мой заказ?'), 'ru');
});

test('classifier language output is normalised, never trusted raw', () => {
  assert.equal(normalizeLanguageCode('Arabic', 'en', 'وين طلبي؟'), 'ar');
  assert.equal(normalizeLanguageCode('ar-SA', 'en', 'وين طلبي؟'), 'ar-sa');
  assert.equal(normalizeLanguageCode('Russian', 'en', 'Где мой заказ?'), 'ru');
  // Nonsense falls back to the script of the customer's message, not the stored profile.
  assert.equal(normalizeLanguageCode('', 'en', 'وين طلبي؟'), 'ar');
  assert.equal(normalizeLanguageCode('??', 'ar', 'Where is my order?'), 'en');
  assert.equal(languageName('ru'), 'Russian');
  assert.equal(languageName('ar'), 'Arabic');
});

test('a mixed Arabic reply is flagged with the foreign words it carried', () => {
  const mixed = 'فيه Blast Aerosol - Smoke و Blast Aerosol - Toilet، والإجمالي 56.50 درهم. تحب أوصلك بم colleague؟';
  const violations = findLanguageViolations(mixed, 'ar');
  assert.ok(violations.includes('Blast'));
  assert.ok(violations.includes('colleague'));
});

test('a pure Arabic reply passes even with numbers, order ids, urls and emails', () => {
  const pure =
    'طلبك رقم 19 حالته قيد الانتظار، والإجمالي 56.50 درهم. تفاصيل الطلب على https://drscent.ae/orders/19 وأي مساعدة راسلنا على care@drscent.ae.';
  assert.deepEqual(findLanguageViolations(pure, 'ar'), []);
});

test('an Arabic reply with no Arabic at all is flagged (wrong language)', () => {
  assert.ok(findLanguageViolations('Your order 19 is on the way.', 'ar').length > 0);
});

test('an English reply must not carry Arabic script', () => {
  assert.ok(findLanguageViolations('Your order is on the way وين طلبي', 'en').length > 0);
  assert.deepEqual(findLanguageViolations('Your order 19 is on the way.', 'en'), []);
});

test('Russian reply must be Cyrillic and free of Latin words', () => {
  assert.ok(findLanguageViolations('Ваш заказ 19 уже в пути - Standard Delivery.', 'ru').includes('Standard'));
  assert.deepEqual(findLanguageViolations('Ваш заказ 19 уже в пути.', 'ru'), []);
});

test('system prompt demands one language and forbids copying English catalogue labels', () => {
  const request: AgentRequest = {
    tenantId: 't',
    conversationId: 'c',
    message: 'وين طلبي؟',
    language: 'en',
    customer: {
      customerId: 'cust',
      displayName: null,
      verified: false,
      preferredLanguage: 'en',
      tags: [],
      totalConversations: 1,
      lastInteractionAt: null,
      emailVerified: false,
    },
    history: [],
    availableTools: [],
  };
  const prompt = buildSystemPrompt(request, { language: 'ar', businessData: true });
  assert.match(prompt, /Write the ENTIRE reply in Arabic only/);
  assert.match(prompt, /Translate the VERIFIED BUSINESS DATA into Arabic/);
  assert.match(prompt, /Never mix two languages/);
  // The stored profile said English; the message language (Arabic) wins.
  assert.doesNotMatch(prompt, /Reply in English/);
});

test('facts prompt tells the model to translate product names and currency', () => {
  const request: AgentRequest = {
    tenantId: 't',
    conversationId: 'c',
    message: 'وين طلبي؟',
    language: 'en',
    customer: {
      customerId: 'cust',
      displayName: null,
      verified: true,
      preferredLanguage: 'en',
      tags: [],
      totalConversations: 1,
      lastInteractionAt: null,
      emailVerified: true,
    },
    history: [],
    availableTools: [],
    channel: 'WHATSAPP',
  };
  const classification: Classification = {
    intent: 'product_question',
    language: 'ar',
    confidence: 0.9,
    requiresBusinessData: true,
    requiresHuman: false,
    reason: 'product price',
  };
  const prompt = buildAnswerPromptWithFacts(
    request,
    classification,
    {
      kind: 'products',
      currency: 'aed',
      empty: false,
      products: [
        {
          title: 'Blast Aerosol - Smoke',
          handle: 'blast-aerosol-smoke',
          price: 'AED 30.00',
          currency: 'aed',
          inStock: true,
          sku: null,
          variant: null,
          url: null,
        },
      ],
    },
    'ar',
  );
  assert.match(prompt, /Reply language: Arabic/);
  assert.match(prompt, /Write each product name in Arabic/);
  assert.match(prompt, /write the currency in Arabic/);
  // The old bilingual "Arabic: X / English: Y" example that encouraged mixing is gone.
  assert.doesNotMatch(prompt, /Arabic: "/);
});
