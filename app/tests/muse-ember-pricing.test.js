'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {requestRates,requestCostNano}=require('../lib/pricing');
test('Muse Ember 1.1 reference price and uncertain transition',()=>{
 const at=Date.parse('2026-12-09T12:00:00Z');
 assert.deepEqual(requestRates('muse-ember',1000,Date.parse('2026-12-07T12:00:00Z')),[.1,.004,.5]);
 assert.deepEqual(requestRates('muse-ember-1.1-free',1000,at),[.07,.002,.35]);
 assert.equal(requestCostNano('muse-ember-1.1-free',{prompt:1000000,cached:500000,completion:1000000},at),386000000);
});
