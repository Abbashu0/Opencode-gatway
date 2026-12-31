'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {requestRates,requestCostNano,referenceId,catalog}=require('../lib/pricing');
const now=Date.parse('2026-12-06T12:00:00Z');
test('live free aliases map to documented reference prices, not actual charges',()=>{
 const expected={
  'deepseek-v4.1-flash-free':[.15,.003,.6],
  'hy4-flash-free':[.07,.003,.281],
  'mimo-v2.6-flash-free':[.14,.0028,.28],
  'nemotron-3.5-lightning-free':[.06,.03,.16],
  'nemotron-3.5-super-vl-free':[.15,.02,.5],
  'subq-savant-1.4-free':[.1,.01,.5]
 };
 for(const [id,rates] of Object.entries(expected))assert.deepEqual(requestRates(id,1000,now),rates,id);
 assert.equal(referenceId('subq-savant-1.4-free'),'subq-savant-1.4');
 assert.equal(catalog.asOf,'2026-12-31');
});
test('stealth and unverified models remain unpriced',()=>{
 for(const id of ['big-pickle','flint-40b-free','iceman-free','tidepool-alpha-free','seaglass-alpha-free','tinsel-alpha-free','flint-v1.1-free','crux-alpha-free'])assert.equal(requestCostNano(id,{prompt:100,completion:10,cached:0},now),null,id);
 assert.deepEqual(requestRates('longcat-2.5-free',1000,now),[.3,.006,1.2]);
 assert.deepEqual(requestRates('inkling-2-small-free',1000,now),[.3,.03,1]);
});
test('Google price changes preserve the prior rate and the uncertain boundary',()=>{
 assert.deepEqual(requestRates('gemini-4-carbon',100,Date.parse('2026-11-30T12:00:00Z')),[2,.1,10]);
 assert.equal(requestRates('gemini-4-carbon',100,Date.parse('2026-12-01T12:00:00Z')),null);
 assert.deepEqual(requestRates('gemini-4-carbon',100,Date.parse('2026-12-02T00:00:00Z')),[4,.2,20]);
});
