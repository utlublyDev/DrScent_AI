import assert from 'node:assert/strict';
import test from 'node:test';
import { detectPolicyConflicts, englishHintsForArabic } from './knowledge';
import type { KnowledgeCitation, PolicyFact } from './tools';

const uae: PolicyFact = {
  topic: 'delivery',
  market: 'united arab emirates',
  marketName: 'United Arab Emirates',
  options: [],
  summary: '',
  fee: { amount: 25, formatted: 'AED 25.00', currency: 'aed' },
  freeOver: { amount: 100, formatted: 'AED 100.00', currency: 'aed' },
  eta: { minDays: 2, maxDays: 3 },
  inCity: ['Dubai', 'Abu Dhabi', 'Sharjah', 'Ajman'],
  inCityEtaHours: 48,
  remoteEtaMinHours: 48,
  remoteEtaMaxHours: 72,
  warrantyMonths: 12,
  cod: { available: true, fee: null },
};

function chunk(text: string, id = 'c1'): KnowledgeCitation {
  return { id, source: 'website', url: 'https://dr-scent.com/delivery-policy/', locale: 'en', score: 0.9, text };
}

test('website copy that says 24h in-city conflicts with the approved 48h policy', () => {
  const conflicts = detectPolicyConflicts(
    [chunk('Delivery in 24 hrs (Within city – Dubai, Abu Dhabi, Sharjah, and Ajman).')],
    uae,
  );
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0]!.field, 'in_city_hours');
  assert.equal(conflicts[0]!.policy, '48');
  assert.equal(conflicts[0]!.copy, '24');
  assert.equal(conflicts[0]!.chunkId, 'c1');
});

test('an invented free-delivery threshold conflicts with the approved AED 100', () => {
  const conflicts = detectPolicyConflicts([chunk('Free Delivery on orders above AED 250.')], uae);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0]!.field, 'free_over');
  assert.equal(conflicts[0]!.policy, '100');
  assert.equal(conflicts[0]!.copy, '250');
});

test('matching copy produces no conflict', () => {
  assert.equal(
    detectPolicyConflicts(
      [chunk('Free delivery on orders above AED 100. Delivery within 48 hours inside the city.')],
      uae,
    ).length,
    0,
  );
  assert.equal(detectPolicyConflicts([chunk('All devices carry a 1-year warranty.')], uae).length, 0);
});

test('no approved policy means no conflict claims', () => {
  assert.equal(detectPolicyConflicts([chunk('Free Delivery on orders above AED 250.')], null).length, 0);
});

test('Arabic queries get deterministic English hints for the fallback search', () => {
  assert.match(englishHintsForArabic('كم مدة الضمان؟'), /warranty/);
  assert.match(englishHintsForArabic('وش مكونات معطر الأقمشة؟'), /ingredients/);
  assert.match(englishHintsForArabic('كيف أنظف الجهاز؟'), /cleaning|how to use/);
});

test('Arabic WhatsApp phrasings get the right English fallback hints (Phase 16B)', () => {
  assert.match(englishHintsForArabic('وش يغطي جهاز DR BIG؟'), /coverage/);
  assert.match(englishHintsForArabic('كيف اعبي الزيت؟'), /refill/);
  assert.match(englishHintsForArabic('هل تشتغل على كهربا؟'), /voltage/);
});
