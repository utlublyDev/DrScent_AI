import assert from 'node:assert/strict';
import test from 'node:test';
import { planTurn, productQuery } from './plan';
import type { AgentRequest } from './agent-state';

/**
 * Phase 14, Fix B: the routing rules that stopped the agent redirecting shoppers to an
 * employee. Each case below was measured against the live agent on 2026-12-27 - the first
 * test is the message that reproduced the complaint verbatim.
 */

function request(message: string, history: AgentRequest['history'] = []): AgentRequest {
  return {
    tenantId: 't',
    conversationId: 'c',
    message,
    language: /[\u0600-\u06FF]/.test(message) ? 'ar' : 'en',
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
    history,
    availableTools: ['product_search', 'order_status'],
    channel: 'WEB',
  };
}

test('the living-room diffuser question is a product question, never a hand-off', () => {
  const plan = planTurn(request('What diffuser do you recommend for a living room?'));
  assert.equal(plan.action, 'product');
  assert.equal(plan.intent, 'product_question');
  assert.match(plan.searchQuery ?? '', /diffuser/);
});

test('discovery questions route to their tool', () => {
  assert.equal(planTurn(request('Show me your best sellers.')).action, 'best_sellers');
  assert.equal(planTurn(request("What are today's offers?")).action, 'offers');
  assert.equal(planTurn(request('أرني الأكثر مبيعاً؟')).action, 'best_sellers');
  assert.equal(planTurn(request('عندكم عروض اليوم؟')).action, 'offers');
});

test('an Arabic return POLICY question is not a refund demand', () => {
  const plan = planTurn(request('وش سياسة الاسترجاع؟'));
  assert.equal(plan.action, 'policy');
  assert.equal(plan.policyTopic, 'returns');
});

test('policy questions about delivery and payment are answered, not escalated', () => {
  assert.equal(planTurn(request('How long does delivery take to Dubai?')).policyTopic, 'delivery');
  assert.equal(planTurn(request('Can I pay cash on delivery?')).policyTopic, 'payment');
  assert.equal(planTurn(request('كم مدة التوصيل للرياض؟')).policyTopic, 'delivery');
});

test('a city named in the message scopes the policy answer to its market', () => {
  // Medusa's regions are countries and its shipping options are named per country, so the
  // city has to become a market before the options are read - otherwise every GCC option
  // is quoted at once.
  assert.equal(planTurn(request('How long does delivery take to Dubai?')).market, 'united arab emirates');
  assert.equal(planTurn(request('كم مدة التوصيل للرياض؟')).market, 'saudi arabia');
  assert.equal(planTurn(request('Do you deliver to Doha?')).market, 'qatar');
  assert.equal(planTurn(request('Can I pay cash on delivery?')).market, undefined);
});

test('escalation stays for the four cases that need a human', () => {
  assert.equal(planTurn(request('I want to talk to a human.')).escalateReason, 'human_requested');
  assert.equal(planTurn(request('أبي أكلم موظف')).escalateReason, 'human_requested');
  assert.equal(planTurn(request('I want a refund for my order, it arrived broken.')).escalateReason, 'refund_request');
  assert.equal(planTurn(request('This is unacceptable, I am filing a complaint.')).escalateReason, 'complaint');
});

test('an order question with a real problem is still an order question', () => {
  const plan = planTurn(request('Where is my order 48?'));
  assert.equal(plan.action, 'order');
});

test('a repeated unanswered need escalates after the second try', () => {
  // The inbound pipeline stores the message first, so `history` ends with the turn in flight.
  const history: AgentRequest['history'] = [
    { role: 'customer', content: 'do you sell bakhoor sticks', at: '2026-12-27T10:00:00Z' },
    { role: 'agent', content: 'Which scent are you after?', at: '2026-12-27T10:00:05Z' },
    { role: 'customer', content: 'do you sell bakhoor sticks', at: '2026-12-27T10:01:00Z' },
  ];
  const plan = planTurn(request('do you sell bakhoor sticks', history));
  assert.equal(plan.escalateReason, 'two_failed_attempts');
});

test('a first question is never escalated just because a previous turn existed', () => {
  const history: AgentRequest['history'] = [
    { role: 'customer', content: 'hello', at: '2026-12-27T10:00:00Z' },
    { role: 'agent', content: 'Welcome to Dr. Scent. How can I help you today?', at: '2026-12-27T10:00:05Z' },
    { role: 'customer', content: 'ok, where is my order now?', at: '2026-12-27T10:01:00Z' },
  ];
  const plan = planTurn(request('ok, where is my order now?', history));
  assert.equal(plan.action, 'order');
  assert.equal(plan.escalateReason, undefined);
});

test('knowledge questions route to knowledge_search before any answer (Phase 16)', () => {
  const warranty = planTurn(request('What is the warranty on your devices?'));
  assert.equal(warranty.action, 'knowledge');
  assert.equal(warranty.knowledgeQuery, 'What is the warranty on your devices?');
  assert.equal(planTurn(request('كم مدة الضمان؟')).action, 'knowledge');
  // Comparison that names products runs BOTH tools (catalogue + knowledge) and merges the facts.
  const compare = planTurn(request('What is the difference between the mini fabric spray and the aerosol?'));
  assert.ok(compare.knowledgeQuery);
  assert.equal(compare.action, 'product');
  assert.ok(planTurn(request('كيف أستخدم جهاز التعطير؟')).knowledgeQuery);
});

test('combined questions keep the product lookup and add a knowledge lookup', () => {
  const plan = planTurn(request('How much is the Amber mini fabric spray and what are its scent notes?'));
  assert.equal(plan.action, 'product');
  assert.match(plan.searchQuery ?? '', /amber|fabric spray/);
  assert.ok(plan.knowledgeQuery);
  const ar = planTurn(request('بكم زيت العود وكم تدوم البطارية؟'));
  assert.equal(ar.action, 'product');
  assert.ok(ar.knowledgeQuery);
});

test('delivery timing stays a policy question, not a knowledge lookup', () => {
  const plan = planTurn(request('How long does delivery take to Dubai?'));
  assert.equal(plan.action, 'policy');
  assert.equal(plan.policyTopic, 'delivery');
  assert.equal(plan.knowledgeQuery, undefined);
});

test('Arabic nouns reach the English catalogue, plurals are singularised', () => {
  assert.match(productQuery('وش تنصحني بجهاز تعطير لغرفة الجلوس؟') ?? '', /diffuser/);
  const oudy = productQuery('عندكم بخاخ عودي؟') ?? '';
  assert.match(oudy, /fabric spray/);
  assert.match(oudy, /oudy/);
  assert.equal(productQuery('show me your diffusers'), 'diffuser');
  assert.equal(productQuery('هل عندكم زيوت عطرية؟'), 'aroma oil');
});

/**
 * Phase 16B — measured on real WhatsApp threads: short, dialect and misspelled phrasings
 * were falling through to `answer` (model without data -> "let me connect you to a colleague")
 * or being mis-routed to the delivery policy.
 */
test('Phase 16B: "how long" alone is never a delivery question', () => {
  assert.equal(planTurn(request('how long warranty')).action, 'knowledge');
  assert.equal(planTurn(request('how long warranty')).policyTopic, undefined);
  assert.equal(planTurn(request('how long does the battery last')).action, 'knowledge');
  assert.equal(planTurn(request('how long does the battery last')).policyTopic, undefined);
  // real delivery questions still land on the policy answer - including Gulf dialect
  assert.equal(planTurn(request('How long does delivery take to Dubai?')).policyTopic, 'delivery');
  assert.equal(planTurn(request('هل تقدرو توصلو لقطر')).policyTopic, 'delivery');
});

test('Phase 16B: typo and Arabic coverage questions reach knowledge_search', () => {
  assert.equal(planTurn(request('dr big covrage')).action, 'knowledge');
  assert.equal(planTurn(request('dr big covrage')).knowledgeQuery, 'dr big covrage');
  assert.equal(planTurn(request('وش يغطي DR BIG')).action, 'knowledge');
  assert.equal(planTurn(request('does it work on 220v')).action, 'knowledge');
  assert.equal(planTurn(request('كم فولت للجهاز؟')).action, 'knowledge');
});

test('Phase 16B: generic discovery with no product noun goes to the product list', () => {
  for (const q of [
    'What products you have for my gym',
    'What collection you have',
    'What your selling',
    'انت اقترح لي من الي عندكم',
    'وش عندكم',
  ]) {
    const plan = planTurn(request(q));
    assert.equal(plan.action, 'best_sellers', q);
    assert.equal(plan.reason, 'pattern:discovery', q);
  }
});

test('Phase 16B: "I want device" is a diffuser lookup, not a hand-off', () => {
  const plan = planTurn(request('I want device'));
  assert.equal(plan.action, 'product');
  assert.equal(plan.searchQuery, 'diffuser');
});
