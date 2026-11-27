'use strict';
/*
 * Manual live probe: drives the transport directly (no gateway in front) and
 * reports what actually happened. Consumes a few free-tier turns.
 *
 *   node tests/live-probe.js [model]
 */
const http = require('node:http');
const path = require('node:path');
const { createTransport } = require('../lib/transport');
const { resolveExecutable, promptPolicy } = require('../lib/models');
const { resolveRuntimeDir, seedRuntime } = require('../lib/runtime');
const config = require('../config.json');

if (config.channels?.enabled) {
  console.error('This direct-transport probe does not manage Route64. Use the running gateway for live tests.');
  process.exit(1);
}

const model = process.argv.slice(2).find(value => !value.startsWith('-')) || 'deepseek-v4.1-flash-free';
const root = path.resolve(__dirname, '..');
const runtimeDir = process.env.OC_RUNTIME_DIR || seedRuntime(path.join(root, 'runtime'), resolveRuntimeDir(root, config.runtime));
const transport = createTransport({
  runtimeDir,
  executable: process.env.OPENCODE_ADAPTER_EXE || resolveExecutable().path,
  agent: 'oc-api',
  idleMs: 120000,
  toolWaitMs: 120000,
  log: line => console.log('[transport]', line),
});

/*
 * Probe the shape the server actually sends: a gated free model keeps the
 * built-in agent and its native tools, and asking for the private agent is
 * refused upstream as if the quota were spent.
 */
const slash = model.indexOf('/');
const shape = promptPolicy(config, {
  providerID: slash > 0 ? model.slice(0, slash) : 'opencode',
  modelID: slash > 0 ? model.slice(slash + 1) : model,
});

const server = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  try {
    const result = await transport.complete(JSON.parse(raw), res, 'probe');
    if (res.writableEnded === false && !res.headersSent) { res.writeHead(502); res.end('{}'); }
    console.error('[result]', JSON.stringify(result));
  } catch (error) {
    if (!res.headersSent) { res.writeHead(error.status || 500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { type: error.type, message: error.message } })); }
    else if (!res.destroyed) res.destroy();
    console.error('[threw]', error.status, error.type, error.message);
  }
});

const tool = {
  type: 'function',
  function: {
    name: 'get_weather',
    description: 'Get the current weather for a city.',
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false },
  },
};

async function readResponse(response) {
  const text = await response.text();
  return { status: response.status, type: response.headers.get('content-type'), text };
}

async function main() {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { 'content-type': 'application/json' };
  try {
    if (!process.argv.includes('--tools-only')) {
      console.log('--- A. plain streamed answer ---');
      const a = await fetch(base, {
        method: 'POST', headers,
        body: JSON.stringify({ model, stream: true, messages: [{ role: 'system', content: 'Answer in one short sentence.' }, { role: 'user', content: 'Name the capital of France.' }], ...shape }),
      });
      const bodyA = await a.text();
      const frames = bodyA.split('\n\n').filter(Boolean);
      const contents = frames.map(frame => { try { const data = JSON.parse(frame.replace(/^data: /, '')); return data.choices?.[0]?.delta?.content || ''; } catch { return ''; } });
      console.log(JSON.stringify({
        status: a.status,
        contentType: a.headers.get('content-type'),
        frames: frames.length,
        textFrames: contents.filter(Boolean).length,
        done: bodyA.includes('[DONE]'),
        text: contents.join('').slice(0, 200),
      }));
      if (process.argv.includes('--plain')) return;
    }

    console.log('--- B. client tool call ---');
    const messages = [{ role: 'user', content: 'Use the get_weather tool for Baghdad, then report the result.' }];
    const b = await fetch(base, { method: 'POST', headers, body: JSON.stringify({ model, messages, tools: [tool], max_completion_tokens: 400, ...shape }) });
    const bodyB = await readResponse(b);
    console.log(JSON.stringify({ status: bodyB.status, body: bodyB.text.slice(0, 2000) }));
    const parsed = JSON.parse(bodyB.text);
    const call = parsed.choices?.[0]?.message?.tool_calls?.[0];
    if (!call) throw new Error('no tool call returned');

    console.log('--- C. continuation with the tool result ---');
    messages.push(parsed.choices[0].message, { role: 'tool', tool_call_id: call.id, content: 'Sunny, 25 C in Baghdad.' });
    const c = await fetch(base, { method: 'POST', headers, body: JSON.stringify({ model, messages, tools: [tool], stream: true, ...shape }) });
    const bodyC = await c.text();
    const framesC = bodyC.split('\n\n').filter(Boolean);
    const contentsC = framesC.map(frame => { try { const data = JSON.parse(frame.replace(/^data: /, '')); return data.choices?.[0]?.delta?.content || ''; } catch { return ''; } });
    const finalText = contentsC.join('');
    console.log(JSON.stringify({
      status: c.status,
      frames: framesC.length,
      done: bodyC.includes('[DONE]'),
      mentionsResult: /sunny|25/i.test(finalText),
      text: finalText.slice(0, 300),
    }));
  } finally {
    transport.close();
    server.closeAllConnections();
    server.close();
  }
}

main().then(() => { process.exitCode = 0; }).catch(error => { console.error('FAILED:', error.message); process.exitCode = 1; });
