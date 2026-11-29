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
const { capVariant } = require('../lib/variant');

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
