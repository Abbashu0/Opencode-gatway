'use strict';
/*
 * Per-model tool matrix: does this free model produce a native tool call, and
 * does a tool result resume the same turn?
 *
 *   node tests/tool-matrix.js [model ...]
 *
 * One request per model (plus one continuation for models that answered).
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

const defaults = ['deepseek-v4.1-flash-free', 'mimo-v2.6-flash-free', 'hy4-flash-free', 'nemotron-3.5-lightning-free'];
const models = process.argv.slice(2).filter(value => !value.startsWith('-'));
if (!models.length) models.push(...defaults);

const root = path.resolve(__dirname, '..');
/*
 * The matrix must run where the server runs the child, not in the repository
 * copy: starting OpenCode inside this workspace loads its AGENTS.md and MCP
 * servers, which changes both the request and the answer.
 */
const runtimeDir = process.env.OC_RUNTIME_DIR || seedRuntime(path.join(root, 'runtime'), resolveRuntimeDir(root, config.runtime));
const transport = createTransport({
  runtimeDir,
  executable: resolveExecutable().path,
  agent: 'oc-api',
  idleMs: 180000,
  toolWaitMs: 180000,
  log: line => console.log('[transport]', line),
});

const tool = {
  type: 'function',
  function: {
    name: 'get_weather',
    description: 'Get the current weather for a city.',
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false },
  },
};

const server = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  try {
    await transport.complete(JSON.parse(raw), res, 'matrix');
  } catch (error) {
    if (!res.headersSent) { res.writeHead(error.status || 500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { type: error.type, message: error.message } })); }
    else if (!res.destroyed) res.destroy();
  }
});

async function one(base, model) {
  const headers = { 'content-type': 'application/json' };
  const messages = [{ role: 'user', content: 'Use the get_weather tool for Baghdad, then tell me the weather in one sentence.' }];
  /*
   * Ask for the same shape the server sends. A gated free model keeps the
   * built-in agent and its native tools; asking for it with the private agent
   * is refused upstream and would test a path no client ever uses.
   */
  const slash = model.indexOf('/');
  const policy = promptPolicy(config, {
    providerID: slash > 0 ? model.slice(0, slash) : 'opencode',
    modelID: slash > 0 ? model.slice(slash + 1) : model,
  });
  const started = Date.now();
  const response = await fetch(base, {
    method: 'POST', headers,
    body: JSON.stringify({ model, messages, tools: [tool], max_completion_tokens: 300, ...policy }),
  });
  const text = await response.text();
  if (response.status !== 200) return { model, status: response.status, error: text.slice(0, 160) };
  const parsed = JSON.parse(text);
  const message = parsed.choices?.[0]?.message;
  const call = message?.tool_calls?.[0];
  if (!call) {
    return { model, status: 200, toolCall: false, finish: parsed.choices?.[0]?.finish_reason, content: (message?.content || '').slice(0, 120) };
  }
  messages.push(message, { role: 'tool', tool_call_id: call.id, content: 'Sunny, 25 C in Baghdad.' });
  const follow = await fetch(base, {
    method: 'POST', headers,
    body: JSON.stringify({ model, messages, tools: [tool], max_completion_tokens: 1200, ...policy }),
  });
  const followText = await follow.text();
  const followMessage = JSON.parse(followText).choices?.[0]?.message || {};
  const final = followMessage.content || '';
  return {
    model,
    status: 200,
    toolCall: true,
    name: call.function.name,
    args: call.function.arguments,
    continuationStatus: follow.status,
    finish: JSON.parse(followText).choices?.[0]?.finish_reason,
    reasoningChars: (followMessage.reasoning_content || '').length,
    mentionsResult: /sunny|25/i.test(final),
    final: final.slice(0, 160),
    ms: Date.now() - started,
  };
}

async function main() {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const results = [];
  for (const model of models) {
    try {
      const result = await one(base, model);
      results.push(result);
      console.log(JSON.stringify(result));
    } catch (error) {
      results.push({ model, failed: error.message });
      console.log(JSON.stringify({ model, failed: error.message }));
    }
  }
  console.log('--- summary ---');
  for (const result of results) {
    console.log(`${result.model.padEnd(34)} ${result.toolCall ? 'TOOL OK' : result.failed ? 'ERROR' : 'NO TOOL CALL'}${result.mentionsResult ? ' + result used' : ''}`);
  }
  transport.close();
  server.closeAllConnections();
  server.close();
}

main().catch(error => { console.error('FAILED:', error.message); process.exitCode = 1; });
