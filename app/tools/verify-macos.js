'use strict';
// Verifies the already-running gateway without printing keys, tunnel data or responses.
const assert = require('node:assert/strict');
const config = require(process.env.OPENCODE_ADAPTER_CONFIG || '../config.json');
const base = 'http://127.0.0.1:' + config.port;
const headers = { authorization: 'Bearer ' + config.apiKey, 'content-type': 'application/json' };
const model = 'deepseek-v4.1-flash-free';
const checks = [];
async function get(path, options = {}) {
  return fetch(base + path, { ...options, headers, signal: AbortSignal.timeout(180000) });
}
function pass(label, result) {
  assert.ok(result, label);
  checks.push(label);
  console.log('PASS: ' + label);
}
function turns(health) {
  return (health.channels?.rows || []).reduce((sum, row) => sum + (Number(row.calls) || 0), 0);
}
async function post(body) {
  const r = await get('/v1/chat/completions', { method: 'POST', body: JSON.stringify(body) });
  if (!r.ok) {
    const json = await r.json().catch(() => ({}));
    throw new Error('Model request failed (HTTP ' + r.status + ', ' + (json.error?.type || 'unknown') + ')');
  }
  return r;
}
async function main() {
  pass('gateway is live', (await get('/live')).ok);
  const ready = await get('/ready');
  pass('gateway is ready', ready.ok && (await ready.json()).ready === true);
  const before = await (await get('/health')).json();
  pass('live catalogue available', before.catalog?.ok && !!before.catalog?.executableVersion);
  pass('Route64 channel is online', before.channels?.enabled === true && before.channels?.online === true);
  const catalogue = await (await get('/v1/models')).json();
  pass('free test model is available', (catalogue.data || []).some(m => m.id === model));
  const response = await post({ model, stream: true, messages: [{ role: 'user', content: 'Say hello briefly.' }] });
  const raw = await response.text();
  const frames = raw.split(/\r?\n\r?\n/).flatMap(f => f.split(/\r?\n/))
    .filter(line => line.startsWith('data:')).map(line => line.slice(5).trim());
  const events = frames.filter(x => x.startsWith('{')).map(x => JSON.parse(x));
  pass('streamed model answer completed', /text\/event-stream/i.test(response.headers.get('content-type') || '') &&
    frames.includes('[DONE]') && events.some(x => x.choices?.[0]?.delta?.content));
  const tool = { type: 'function', function: { name: 'get_weather', description: 'Get weather for a city',
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } };
  const messages = [{ role: 'user', content: 'Call get_weather for Baghdad then report the result.' }];
  const first = await (await post({ model, messages, tools: [tool] })).json();
  const call = first.choices?.[0]?.message?.tool_calls?.[0];
  pass('native tool call returned', first.choices?.[0]?.finish_reason === 'tool_calls' && call?.function?.name === 'get_weather');
  messages.push(first.choices[0].message, { role: 'tool', tool_call_id: call.id, content: 'Sunny, 25 C.' });
  const second = await (await post({ model, messages, tools: [tool] })).json();
  pass('tool result continuation returned', !!second.choices?.[0]?.message?.content);
  const after = await (await get('/health')).json();
  pass('channel recorded the test turns', turns(after) > turns(before));
  console.log('RESULT: ALL CHECKS PASSED');
}
main().catch(error => {
  console.error('RESULT: FAILED at ' + (error.message || 'unknown error'));
  console.error('Completed checks: ' + checks.length);
  process.exitCode = 1;
});
