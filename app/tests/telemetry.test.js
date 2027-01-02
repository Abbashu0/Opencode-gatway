'use strict';
/*
 * Offline tests for the telemetry that feeds the TUI: cache accounting, TTFT
 * samples, the 100-event log and loading a file written by an older version.
 *
 *   node --test tests/
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Telemetry, normalizeUsage, cacheInfo } = require('../lib/telemetry');

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-telemetry-'));
  return path.join(dir, 'usage.json');
}

const usage = { prompt: 1000, completion: 50, total: 1050, reasoning: 5, cached: 800 };

test('cached prompt tokens, TTFT and the finish reason reach the dashboard state', () => {
  const file = tempFile();
  const telemetry = new Telemetry(file);
  const item = telemetry.begin('r1', 'beam-free', true);
  telemetry.finish(item, true, 200, usage, null, 42.5, { ttftMs: 2530, finish: 'stop' });

  const state = telemetry.snapshot();
  assert.equal(state.promptTokens, 1000);
  assert.equal(state.cachedTokens, 800);
  assert.equal(state.cacheKnownPromptTokens, 1000);
  assert.equal(state.cacheReported, 1);
  assert.deepEqual(cacheInfo(state), { reported: 1, known: 1000, cached: 800, uncached: 200, unknown: 0 });
  assert.equal(state.ttfs['beam-free'].average, 2530);
  assert.equal(state.speeds['beam-free'].average, 42.5);
  assert.equal(state.perModel['beam-free'].cachedTokens, 800);

  const event = state.events.at(-1);
  assert.match(event.text, /completed · HTTP 200/);
  assert.match(event.text, /finish=stop/);
  assert.equal(event.tps, 42.5);
  assert.equal(event.ttftMs, 2530);
});

test('a failed turn has no TPS, TTFT or token share and stays in the log', () => {
  const telemetry = new Telemetry(null);
  const item = telemetry.begin('r2', 'big-pickle', true);
  telemetry.finish(item, false, 429, null, 'quota', null, { ttftMs: null, finish: null });
  const state = telemetry.snapshot();
  assert.equal(state.cachedTokens, 0);
  assert.equal(state.ttfs['big-pickle'], undefined, 'a failure must not contribute a TTFT sample');
  const event = state.events.at(-1);
  assert.equal(event.level, 'error');
  assert.equal(event.tps, null);
  assert.equal(event.ttftMs, null);
});

test('the log keeps the newest 100 events', () => {
  const telemetry = new Telemetry(null);
  for (let index = 0; index < 105; index++) telemetry.log('model · queued ' + index);
  const state = telemetry.snapshot();
  assert.equal(state.events.length, 100);
  assert.match(state.events[0].text, /queued 5$/);
  assert.match(state.events.at(-1).text, /queued 104$/);
});

test('a usage file written before the cache counters still loads', () => {
  const file = tempFile();
  const key = new Date().toISOString().slice(0, 10);
  const old = {
    day: key,
    requests: 2, completed: 2, failed: 0, promptTokens: 300, completionTokens: 40, totalTokens: 340,
    reasoningTokens: 0, promptReported: 2, completionReported: 2, totalReported: 2, reasoningReported: 2,
    reported: 2, partial: 0, unreported: 0,
    perModel: {
      'beam-free': {
        requests: 2, completed: 2, failed: 0, promptTokens: 300, completionTokens: 40, totalTokens: 340,
        promptReported: 2, completionReported: 2, totalReported: 2, unreported: 0,
      },
    },
    archive: {},
    speedSamples: { 'beam-free': [30] },
    recentEvents: [{ at: Date.now(), text: 'hy4-flash-free · completed', level: 'info', totalTokens: 170 }],
  };
  fs.writeFileSync(file, JSON.stringify(old));
  const telemetry = new Telemetry(file);
  const state = telemetry.snapshot();
  assert.equal(state.persistenceError, null, 'an older file must not be treated as corrupt');
  assert.equal(state.requests, 2);
  assert.equal(state.cachedTokens, 0);
  assert.equal(state.cacheReported, 0);
  assert.equal(state.events.length, 1);
  assert.equal(state.events[0].tps, null);
  assert.equal(state.ttfs['beam-free'], undefined);
  assert.equal(state.speeds['beam-free'].average, 30);
});

test('a priced turn accumulates an EST. USD estimate and an unpriced one stays N/A', () => {
  const telemetry = new Telemetry(null);
  const priced = telemetry.begin('r4', 'deepseek-v4.1-flash-free', true);
  telemetry.finish(priced, true, 200, { prompt: 1000000, completion: 0, total: 1000000, reasoning: 0, cached: 0 }, null, 40, { ttftMs: 1200, finish: 'stop' });
  assert.ok(telemetry.costNanoUsd > 0);
  assert.equal(telemetry.costReported, 1);
  assert.ok(Number.isSafeInteger(telemetry.snapshot().events.at(-1).costNanoUsd));

  const unpriced = telemetry.begin('r5', 'big-pickle', true);
  telemetry.finish(unpriced, true, 200, usage, null, 40, { ttftMs: 900, finish: 'stop' });
  const state = telemetry.snapshot();
  assert.equal(state.costReported, 1, 'an unpriced family must not count as priced traffic');
  assert.equal(state.perModel['big-pickle'].costReported, 0);
  assert.equal(state.perModel['deepseek-v4.1-flash-free'].costNanoUsd, telemetry.costNanoUsd);
});

test('reset clears TPS and TTFT samples together', () => {
  const telemetry = new Telemetry(null);
  const item = telemetry.begin('r3', 'beam-free', true);
  telemetry.finish(item, true, 200, usage, null, 40, { ttftMs: 2000, finish: 'stop' });
  telemetry.resetSpeeds();
  const state = telemetry.snapshot();
  assert.equal(state.speeds['beam-free'], undefined);
  assert.equal(state.ttfs['beam-free'], undefined);
  assert.match(state.events.at(-1).text, /TPS and TTFT measurements reset/);
});

test('a null reasoning counter (old writer) loads as 0 instead of discarding the day', () => {
  const file = tempFile();
  const key = new Date().toISOString().slice(0, 10);
  const doc = {
    day: key,
    requests: 3, completed: 2, failed: 1, promptTokens: 3000, completionTokens: 150, totalTokens: 3150,
    reasoningTokens: null, promptReported: 2, completionReported: 2, totalReported: 2, reasoningReported: 2,
    reported: 2, partial: 0, unreported: 1,
    perModel: {
      'deepseek-v4.1-flash-free': {
        requests: 3, completed: 2, failed: 1, promptTokens: 3000, completionTokens: 150, totalTokens: 3150,
        promptReported: 2, completionReported: 2, totalReported: 2, unreported: 1,
        reasoningTokens: null, reasoningReported: 2, reported: 2, partial: 0,
      },
    },
    archive: {}, speedSamples: {}, ttfsSamples: {}, recentEvents: [],
  };
  fs.writeFileSync(file, JSON.stringify(doc));
  const telemetry = new Telemetry(file);
  const state = telemetry.snapshot();
  assert.equal(state.persistenceError, null, 'null reasoning must not block persistence');
  assert.equal(state.requests, 3);
  assert.equal(state.totalTokens, 3150);
  assert.equal(state.reasoningTokens, 0);
  assert.equal(state.perModel['deepseek-v4.1-flash-free'].reasoningTokens, 0);
});

test('a reasoning turn on a model with a null baseline never writes null back', () => {
  const telemetry = new Telemetry(null);
  /* Simulate the poisoned baseline directly (as loaded from an old file). */
  const item0 = telemetry.begin('r-seed', 'deepseek-v4.1-flash-free', true);
  telemetry.finish(item0, true, 200, { prompt: 1, completion: 1, total: 2, reasoning: 0, cached: 0 }, null, 40, { ttftMs: 100, finish: 'stop' });
  telemetry.perModel.get('deepseek-v4.1-flash-free').reasoningTokens = null;
  const item = telemetry.begin('r-null', 'deepseek-v4.1-flash-free', true);
  telemetry.finish(item, true, 200, { prompt: 10, completion: 5, total: 15, reasoning: 7, cached: 0 }, null, 40, { ttftMs: 100, finish: 'stop' });
  const state = telemetry.snapshot();
  assert.equal(state.perModel['deepseek-v4.1-flash-free'].reasoningTokens, 7);
  assert.equal(state.reasoningTokens, 7);
});

test('normalizeUsage keeps the cached count from an OpenAI-shaped payload', () => {
  assert.equal(normalizeUsage({ input_tokens: 10, output_tokens: 4 }).cached, null);
  assert.equal(normalizeUsage({ prompt_tokens: 10, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 8 } }).cached, 8);
});
