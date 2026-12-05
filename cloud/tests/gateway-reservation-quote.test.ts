import assert from 'node:assert/strict';
import { test } from 'node:test';
import { priceDefinition, quoteDefinition } from '../src/core/catalog';

const offPeak = new Date('2026-12-03T16:50:00Z');
const peak = new Date('2026-12-04T01:00:00Z');

test('a long DeepSeek turn reserves one input budget at the peak price and settles the measured cache split', () => {
  const definition = priceDefinition.parse({
    tariff: { kind: 'deepseek', calendarYear: 2026, holidays: [], calendarSourceUrl: 'https://example.invalid/calendar' },
    rates: [
      { metric: 'input_tokens', unitQuantity: '1000000', price: '2', offPeakPrice: '1' },
      { metric: 'cached_input_tokens', unitQuantity: '1000000', price: '0.04', offPeakPrice: '0.02' },
      { metric: 'output_tokens', unitQuantity: '1000000', price: '8', offPeakPrice: '4' },
    ],
  });
  const limit = 490234n;
  const budget = quoteDefinition(definition, 'CNY', { input_tokens: limit, cached_input_tokens: limit, output_tokens: 8192n }, offPeak, undefined, true);
  assert.equal(budget.chargeMicro, 1359806n);
  assert.equal(budget.tariff, 'peak');
  for (const at of [offPeak, peak]) for (const cached of [0n, 1n, limit / 2n, limit - 1n, limit]) {
    const measured = quoteDefinition(definition, 'CNY', { input_tokens: limit - cached, cached_input_tokens: cached, output_tokens: 8192n }, at);
    assert(measured.chargeMicro <= budget.chargeMicro);
  }
  const previous = quoteDefinition(definition, 'CNY', { input_tokens: 513n, cached_input_tokens: 71168n, output_tokens: 855n }, offPeak);
  assert.equal(previous.chargeMicro, 6964n);
});

test('partition the shared input budget by exact per-token rates with different units, currency conversion and other charges', () => {
  const definition = priceDefinition.parse({
    tariff: { kind: 'constant' },
    rates: [
      { metric: 'input_tokens', unitQuantity: '1000000', price: '2.000000000001' },
      { metric: 'cached_input_tokens', unitQuantity: '1000', price: '0.004' },
      { metric: 'requests', unitQuantity: '1', price: '0.0001' },
    ],
  });
  const quote = (uncached: bigint, cached: bigint, upperBound = false) => quoteDefinition(definition, 'USD',
    { input_tokens: uncached, cached_input_tokens: cached, requests: 1n }, peak, '7.2', upperBound);
  for (const cacheLimit of [0n, 5n, 15n]) {
    const budget = quote(15n, cacheLimit, true);
    assert.deepEqual(budget, quote(15n - cacheLimit, cacheLimit));
    for (let total = 0n; total <= 15n; total++) for (let cached = 0n; cached <= cacheLimit && cached <= total; cached++) {
      assert(quote(total - cached, cached).chargeMicro <= budget.chargeMicro);
    }
  }
});
