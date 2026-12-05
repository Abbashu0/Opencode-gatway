'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { samePrefix56 } = require('../lib/ipv6-prefix');

test('compares all 56 bits of the routed IPv6 prefix', () => {
  assert.equal(samePrefix56('2001:db8:1100:7c01::2', '2001:0db8:1100:7cff::2'), true);
  assert.equal(samePrefix56('2001:db8:1100:7c01::2', '2001:db8:1100:7d01::2'), false);
  assert.equal(samePrefix56('2001:db8:0:700::2', '2001:db8::7ff:0:0:0:2'), true);
  assert.throws(() => samePrefix56('2001:db8::2', 'not-an-ip'));
});
