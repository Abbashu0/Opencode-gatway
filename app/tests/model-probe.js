'use strict';
/*
 * One polite request per model: which free models can answer right now?
 *
 *   node tests/live-probe.js --models hy4-flash-free longcat-2.5-free ...
 *
 * OpenCode's free limits are per model, so a 429 on one model says nothing
 * about the next one. One attempt each, sequential, with a gap.
 */
const http = require('node:http');
const path = require('node:path');
const { createTransport } = require('../lib/transport');
const { resolveExecutable } = require('../lib/models');

const args = process.argv.slice(2).filter(value => !value.startsWith('-'));
const models = args.length ? args : ['hy4-flash-free'];
const gapMs = Number(process.env.PROBE_GAP_MS || 4000);

const root = path.resolve(__dirname, '..');
const transport = createTransport({
  runtimeDir: process.env.OC_RUNTIME_DIR || path.join(root, 'runtime'),
  executable: resolveExecutable(),
  agent: 'oc-api',
  idleMs: 90000,
  toolWaitMs: 90000,
  cooldownFile: path.join(root, 'data', 'cooldown.json'),
  log: line => console.log('[transport]', line),
});

const server = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  try {
    await transport.complete(JSON.parse(raw), res, 'probe');
  } catch (error) {
    if (!res.headersSent) { res.writeHead(error.status || 500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { type: error.type, message: error.message } })); }
    else if (!res.destroyed) res.destroy();
  }
});

async function one(base, model) {
  const started = Date.now();
  try {
    const response = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply with exactly: OK' }], max_completion_tokens: 64 }),
      signal: AbortSignal.timeout(120000),
    });
    const text = await response.text();
    if (response.status !== 200) {
      let type = '', message = '';
      try { const parsed = JSON.parse(text); type = parsed.error?.type || ''; message = parsed.error?.message || ''; } catch {}
      return { model, status: response.status, type, message: message.slice(0, 120), ms: Date.now() - started };
    }
    const body = JSON.parse(text);
    return { model, status: 200, text: (body.choices?.[0]?.message?.content || '').slice(0, 40), usage: body.usage?.total_tokens ?? null, ms: Date.now() - started };
  } catch (error) {
    return { model, status: 0, type: 'exception', message: error.message, ms: Date.now() - started };
  }
}

async function main() {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const results = [];
  for (const model of models) {
    const result = await one(base, model);
    results.push(result);
    console.log(JSON.stringify(result));
    if (model !== models[models.length - 1]) await new Promise(resolve => setTimeout(resolve, gapMs));
  }
  console.log('--- summary ---');
  for (const result of results) {
    console.log(`${result.model.padEnd(34)} ${result.status === 200 ? 'OK  ' + (result.text || '') : result.status + ' ' + (result.type || '')}`);
  }
  transport.close();
  server.closeAllConnections();
  server.close();
}

main().catch(error => { console.error('PROBE FAILED:', error.message); process.exitCode = 1; });
