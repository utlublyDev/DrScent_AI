import assert from 'node:assert/strict';
import test from 'node:test';
import { formatMajorUnits } from './money';

/**
 * Regression: Medusa v2 amounts are major units. The bug this guards against shipped once -
 * a QAR 180.93 order was read out to a customer as "QAR 1.81" because the value was divided by
 * 100 on the way out of the commerce service.
 */
test('formats a major-unit amount exactly as the store returned it', () => {
  assert.equal(formatMajorUnits('qar', 180.93), 'QAR 180.93');
  assert.equal(formatMajorUnits('aed', 19.95), 'AED 19.95');
  assert.equal(formatMajorUnits('AED', 0), 'AED 0.00');
});

test('does not divide whole-number totals', () => {
  assert.equal(formatMajorUnits('sar', 250), 'SAR 250.00');
});

test('accepts the string form and survives junk', () => {
  assert.equal(formatMajorUnits('bhd', '12.5'), 'BHD 12.50');
  assert.equal(formatMajorUnits(undefined, null), 'AED 0.00');
  assert.equal(formatMajorUnits('qar', Number.NaN), 'QAR 0.00');
});
