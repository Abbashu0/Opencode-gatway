'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createLaneGate } = require('../lib/lane-gate');

const job = (token, extra = {}) => ({ token, closed: false, channelId: null, ...extra });
const loadOf = (ids, refs = {}) => () => ids.map(id => ({ id, refs: refs[id] || 0 }));

test('each unproven lane admits one canary; others wait until a lane serves output', async () => {
  const gate = createLaneGate({ pollMs: 5 });
  const load = loadOf([1, 2]);
  const a = job('a'), b = job('b'), c = job('c');
  assert.equal(await gate.enter(a, load), 1);
  assert.equal(await gate.enter(b, load), 2);
  let third = null;
  const p = gate.enter(c, load).then(id => { third = id; });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(third, null);
  a.channelId = 1;
  gate.output(a);
  await p;
  assert.equal(third, 1);
  assert.equal(gate.status([1, 2]).proven, 1);
});

test('a proven lane takes the next turn on the least loaded lane', async () => {
  const gate = createLaneGate({ pollMs: 5 });
  for (const id of [3, 4]) { const j = job('p' + id); await gate.enter(j, loadOf([3, 4])); j.channelId = id; gate.output(j); }
  assert.equal(await gate.enter(job('x'), loadOf([3, 4], { 3: 5, 4: 1 })), 4);
  assert.equal(gate.status([3, 4]).state, 'open');
});

test('refused lanes never pause probing; the next fresh lane is still entered', async () => {
  const gate = createLaneGate({ pollMs: 5 });
  for (const id of [1, 2, 3, 4, 5]) {
    const j = job('c' + id);
    assert.equal(await gate.enter(j, loadOf([id])), id);
    gate.limited(id);
    gate.done(j);
  }
  assert.equal(gate.status([6]).state, 'probing');
  assert.equal(await gate.enter(job('n'), loadOf([6])), 6);
});

test('a proven lane keeps serving after unproven lanes are refused', async () => {
  const gate = createLaneGate({ pollMs: 5 });
  const p = job('p'); await gate.enter(p, loadOf([7])); p.channelId = 7; gate.output(p);
  const c = job('c'); await gate.enter(c, loadOf([7, 8])); // goes to unproven 8
  gate.limited(8);
  assert.equal(gate.status([7]).state, 'open');
  assert.equal(await gate.enter(job('x'), loadOf([7, 9])), 9);
});

test('status never reports cooling', async () => {
  const gate = createLaneGate({ pollMs: 5 });
  for (const id of [1, 2, 3]) { const j = job('s' + id); await gate.enter(j, loadOf([id])); gate.limited(id); }
  const s = gate.status([9]);
  assert.equal(s.state, 'probing');
  assert.equal(s.coolingMs, undefined);
  assert.equal(s.failedLanes, undefined);
  assert.equal(s.breakerLanes, undefined);
});

test('a stalled canary stops blocking its lane after canaryMs', async () => {
  let clock = 0;
  const gate = createLaneGate({ canaryMs: 100, now: () => clock, pollMs: 5 });
  await gate.enter(job('first'), loadOf([2]));
  let second = null;
  const p = gate.enter(job('second'), loadOf([2])).then(id => { second = id; });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(second, null);
  clock = 200;
  await p;
  assert.equal(second, 2);
});

test('a closed job leaves the wait with 499', async () => {
  const gate = createLaneGate({ pollMs: 5 });
  await gate.enter(job('a'), loadOf([5]));
  const b = job('b');
  const waiting = gate.enter(b, loadOf([5]));
  await new Promise(r => setTimeout(r, 10));
  b.closed = true;
  await assert.rejects(waiting, e => e.status === 499);
});

test('proven lanes take at most perLane conversations, then wait while another lane is proving', async () => {
  const gate = createLaneGate({ perLane: 2, pollMs: 5 });
  const p = job('p'); assert.equal(await gate.enter(p, loadOf([1, 2])), 1); p.channelId = 1; gate.output(p); gate.bound(p);
  const c = job('c'); assert.equal(await gate.enter(c, loadOf([1, 2], { 1: 1 })), 2); gate.bound(c); // canary on lane 2
  assert.equal(await gate.enter(job('x'), loadOf([1, 2], { 1: 1, 2: 1 })), 1);
  let next = null;
  const w = gate.enter(job('y'), loadOf([1, 2], { 1: 2, 2: 1 })).then(id => { next = id; });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(next, null);
  c.channelId = 2; gate.output(c);
  await w;
  assert.equal(next, 2);
});

test('with no lane proving, a full proven lane still takes overflow so nothing starves', async () => {
  const gate = createLaneGate({ perLane: 1, pollMs: 5 });
  const p = job('p'); await gate.enter(p, loadOf([4])); p.channelId = 4; gate.output(p); gate.bound(p);
  assert.equal(await gate.enter(job('z'), loadOf([4], { 4: 3 })), 4);
});
