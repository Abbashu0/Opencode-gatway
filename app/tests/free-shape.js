'use strict';
/*
 * The check to run once OpenCode's free lane reopens.
 *
 *   node tests/free-shape.js [--model hy4-flash-free] [--clear] [--stream]
 *
 * It talks to the adapter that is already running (config.json), optionally
 * drops that model's stale quota pause, then sends one turn with a client tool
 * and reports what actually came back. A 200 with a native tool call means the
 * free-lane gate accepted the request shape the adapter now produces.
 */
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const config = JSON.parse(fs.readFileSync(process.env.OPENCODE_ADAPTER_CONFIG || path.join(root, 'config.json'), 'utf8'));
const base = `http://${config.host}:${config.port}`;
const headers = { authorization: 'Bearer ' + config.apiKey, 'content-type': 'application/json' };

const argv = process.argv.slice(2);
const at = argv.indexOf('--model');
const model = at >= 0 ? argv[at + 1] : 'hy4-flash-free';
const clear = argv.includes('--clear');
const stream = argv.includes('--stream');

const tools = [{
  type: 'function',
  function: {
    name: 'get_weather',
    description: 'Current weather for a city',
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  },
}];

async function main() {
  if (clear) {
    const response = await fetch(base + '/admin/clear-cooldown?model=' + encodeURIComponent(model), { method: 'POST', headers });
    console.log('cleared cooldown:', (await response.json()).cleared);
  }

  const models = await (await fetch(base + '/v1/models', { headers })).json();
  const entry = models.data.find(item => item.id === model || item.id.endsWith('/' + model));
  if (!entry) {
    console.log(`model ${model} is not in the catalogue`);
    return;
  }
  console.log(`model ${entry.id}  free=${entry.free}  paused_ms=${entry.paused_ms}`);
  if (entry.paused_ms) console.log(`still paused for ${Math.round(entry.paused_ms / 60000)} minutes; rerun with --clear once the reset has passed`);

  const started = Date.now();
  const response = await fetch(base + '/v1/chat/completions', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: entry.id,
      stream,
      messages: [{ role: 'user', content: 'What is the weather in Baghdad? Use the tool, then answer in one line.' }],
      tools,
      tool_choice: 'auto',
      max_completion_tokens: 512,
    }),
    signal: AbortSignal.timeout(180000),
  });

  if (!stream) {
    const body = await response.json();
    if (!response.ok) {
      console.log(`HTTP ${response.status} ${body.error?.type}: ${body.error?.message}`);
      if (response.headers.get('retry-after')) console.log('retry-after:', response.headers.get('retry-after'));
      return;
    }
    const call = body.choices?.[0]?.message?.tool_calls?.[0];
    console.log(`HTTP 200 in ${Date.now() - started}ms  finish=${body.choices?.[0]?.finish_reason}`);
    console.log('tool_call:', call ? call.function.name + ' ' + call.function.arguments : 'none');
    console.log('text:', JSON.stringify((body.choices?.[0]?.message?.content || '').slice(0, 200)));
    console.log('usage:', JSON.stringify(body.usage));
    console.log(call ? 'PASS: the free lane accepted the adapter request shape and called the client tool'
      : 'PARTIAL: the lane answered, but the model did not call the tool');
    return;
  }

  const text = await response.text();
  if (!response.ok) {
    console.log(`HTTP ${response.status} ${text.slice(0, 300)}`);
    return;
  }
  const frames = text.split('\n').filter(line => line.startsWith('data: ') && !line.includes('[DONE]'))
    .map(line => { try { return JSON.parse(line.slice(6)); } catch { return null; } }).filter(Boolean);
  const deltas = frames.flatMap(frame => frame.choices?.[0]?.delta?.tool_calls || []);
  const content = frames.filter(frame => frame.choices?.[0]?.delta?.content)
    .map(frame => frame.choices[0].delta.content).join('');
  console.log(`HTTP 200 stream in ${Date.now() - started}ms  frames=${frames.length}`);
  console.log('tool_call deltas:', deltas.length, deltas[0]?.function?.name || '');
  console.log('text:', JSON.stringify(content.slice(0, 200)));
  console.log(deltas.length ? 'PASS: streamed tool call on the free lane' : 'PARTIAL: streamed answer without a tool call');
}

main().catch(error => { console.error('CHECK FAILED:', error.message); process.exitCode = 1; });
