'use strict';
/*
 * Offline tests for the EST. USD reference price: alias resolution, the
 * DeepSeek time tier, cached versus uncached input, and the N/A path for a
 * model whose family has no published rate.
 *
 *   node --test tests/pricing.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const pricing = require('../lib/pricing');
const { referenceId, requestCostNano, estimateBucket, estimateModel, estimateNano, formatCost } = pricing;

const OFF_PEAK = Date.parse('2026-11-18T12:00:00Z'); // Wednesday, outside the peak windows
const PEAK = Date.parse('2026-11-18T02:00:00Z'); // Wednesday, 09:00-12:00 Beijing

test('a free alias is priced at its family rate, and a model with no published family stays unpriced', () => {
  assert.equal(referenceId('deepseek-v4.1-flash-free'), 'deepseek-v4.1-flash');
  assert.equal(referenceId('big-pickle'), 'big-pickle');
  assert.equal(requestCostNano('big-pickle', { prompt: 1000, completion: 10, cached: null }, OFF_PEAK), null);
  assert.equal(formatCost(estimateModel('big-pickle', { requests: 1, costReported: 0, costNanoUsd: 0 })), 'N/A');
});

test('uncached input, cached input and output use their own rates', () => {
  const full = requestCostNano('deepseek-v4.1-flash-free', { prompt: 1000000, completion: 0, cached: 0 }, OFF_PEAK);
  const cached = requestCostNano('deepseek-v4.1-flash-free', { prompt: 1000000, completion: 0, cached: 1000000 }, OFF_PEAK);
  const output = requestCostNano('deepseek-v4.1-flash-free', { prompt: 0, completion: 1000000, cached: 0 }, OFF_PEAK);
  assert.equal(full, 150000000, '$0.15 per 1M uncached input tokens');
  assert.equal(cached, 3000000, '$0.003 per 1M cached input tokens');
  assert.equal(output, 600000000, '$0.60 per 1M output tokens');
  assert.equal(formatCost(estimateNano(full)), '$0.15');
});

test('the DeepSeek peak window doubles the rate and an unpriced calendar year is N/A', () => {
  const usage = { prompt: 1000000, completion: 0, cached: 0 };
  assert.equal(requestCostNano('deepseek-v4.1-flash-free', usage, PEAK), 300000000);
  assert.equal(requestCostNano('deepseek-v4.1-flash-free', usage, Date.parse('2027-01-06T02:00:00Z')), 300000000);
  assert.equal(requestCostNano('deepseek-v4.1-flash-free', usage, Date.parse('2027-02-05T02:00:00Z')), 150000000);
  assert.equal(requestCostNano('deepseek-v4.1-flash-free', usage, Date.parse('2028-01-03T02:00:00Z')), null);
});

test('a cached share needs a stated cached count only when the rates differ', () => {
  assert.equal(requestCostNano('deepseek-v4.1-flash-free', { prompt: 1000, completion: 0, cached: null }, OFF_PEAK), null);
  // A family with one flat input rate cannot be misread, so a missing split is priced.
  const flat = { 'flat-model': { rates: [[0.1, 0.1, 0.2]] } };
  assert.equal(requestCostNano('flat-model', { prompt: 1000, completion: 0, cached: null }, OFF_PEAK, flat), 100000);
});

test('a bucket mixes priced and unpriced traffic and marks the total partial', () => {
  const bucket = {
    requests: 3,
    perModel: {
      'deepseek-v4.1-flash-free': { requests: 2, costReported: 2, costNanoUsd: 150000000 },
      'big-pickle': { requests: 1, costReported: 0, costNanoUsd: 0 },
    },
  };
  const estimate = estimateBucket(bucket);
  assert.equal(estimate.priced, 1);
  assert.equal(estimate.unpriced, 1);
  assert.equal(estimate.partial, true);
  assert.equal(formatCost(estimate), '$0.15*');
  assert.equal(formatCost(estimateBucket({})), '$0.00');
  assert.deepEqual(estimateModel('x', undefined), { min: 0, max: 0, priced: 0, unpriced: 0, partial: false, empty: true });
});

test('hy4-flash-free is priced at the Tencent Hy4 Flash list rate', () => {
  assert.equal(referenceId('hy4-flash-free'), 'hy4-flash');
  assert.equal(requestCostNano('hy4-flash-free', { prompt: 1000000, completion: 0, cached: 900000 }, OFF_PEAK), 9700000);
  assert.equal(formatCost(estimateModel('hy4-flash-free', { requests: 1, costReported: 1, costNanoUsd: 9700000 })), '$0.009700');
});

test('open-weight families use a named hosting provider reference price', () => {
  assert.equal(referenceId('nemotron-3.5-lightning-free'), 'nemotron-3.5-lightning');
  assert.equal(referenceId('nemotron-3.5-super-vl-free'), 'nemotron-3.5-super-vl-120b-a12b');
  assert.equal(referenceId('beam-free'), 'beam-1.0-501b-a23b');
  const input = id => requestCostNano(id, { prompt: 1000000, completion: 0, cached: 0 }, OFF_PEAK);
  assert.equal(input('nemotron-3.5-lightning-free'), 60000000);
  assert.equal(input('nemotron-3.5-super-vl-free'), 150000000);
  assert.equal(input('beam-free'), 400000000);
});

test('every live model resolves to a documented price or a documented reason', () => {
  const doc = require('../lib/reference-pricing.json');
  for (const id of ['deepseek-v4.1-flash-free', 'hy4-flash-free', 'mimo-v2.6-flash-free', 'nemotron-3.5-lightning-free', 'nemotron-3.5-super-vl-free', 'beam-free', 'big-pickle', 'flint-40b-free', 'iceman-free', 'tidepool-alpha-free']) {
    const family = referenceId(id);
    const priced = Boolean(doc.models[family]);
    const reason = doc.unpriced[family];
    assert.ok(priced || reason, `${id} (${family}) has neither a rate nor a reason`);
  }
  assert.deepEqual(Object.keys(doc.unpriced).filter(key => ['flint', 'big-pickle', 'iceman', 'tidepool-alpha'].includes(key)).sort(), ['big-pickle', 'flint', 'iceman', 'tidepool-alpha']);
});
