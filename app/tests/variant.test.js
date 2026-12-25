'use strict';
/*
 * Offline tests for the reasoning-effort cap. A 32k-output model can spend the
 * whole answer budget on `max` thinking; OpenCode then aborts after three
 * truncated turns. `variantCap` lowers only `max`, every other effort is kept.
 *
 *   node --test tests/
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { capVariant, clampToVariants } = require('../lib/variant');

test('max is capped to the declared effort', () => {
  assert.equal(capVariant({ variantCap: 'high' }, 'max'), 'high');
});

test('other efforts pass through untouched', () => {
  assert.equal(capVariant({ variantCap: 'high' }, 'low'), 'low');
  assert.equal(capVariant({ variantCap: 'high' }, 'high'), 'high');
  assert.equal(capVariant({ variantCap: 'high' }, null), null);
  assert.equal(capVariant({ variantCap: 'high' }, undefined), undefined);
});

test('a model without a cap keeps max', () => {
  assert.equal(capVariant({}, 'max'), 'max');
  assert.equal(capVariant({ variantCap: null }, 'max'), 'max');
});

test('clampToVariants maps unsupported efforts to the declared default', () => {
  const hy = { variants: ['none', 'high'], variantCap: 'high' };
  assert.equal(clampToVariants(hy, 'low'), 'high');
  assert.equal(clampToVariants(hy, 'medium'), 'high');
  assert.equal(clampToVariants(hy, 'max'), 'high');
  assert.equal(clampToVariants(hy, 'none'), 'none');
  assert.equal(clampToVariants(hy, 'high'), 'high');
  assert.equal(clampToVariants(hy, null), null);
});

test('clampToVariants picks the nearest supported effort without a cap', () => {
  const m = { variants: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'] };
  assert.equal(clampToVariants(m, 'max'), 'xhigh');
  assert.equal(clampToVariants(m, 'low'), 'low');
  assert.equal(clampToVariants({ variants: ['low', 'high', 'max'] }, 'none'), 'low');
});

test('clampToVariants leaves models without a list untouched', () => {
  assert.equal(clampToVariants({}, 'low'), 'low');
  assert.equal(clampToVariants({ variantCap: 'high' }, 'max'), 'high');
  assert.equal(clampToVariants(null, 'high'), 'high');
});
