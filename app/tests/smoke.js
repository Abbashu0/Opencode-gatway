'use strict';
/*
 * Live smoke test for the running adapter (or one it starts itself).
 *
 *   node tests/smoke.js [--keep]
 *
 * It starts `server.js` on a spare port with a throwaway data directory when
 * nothing is listening, then checks health, the catalogue, a streamed answer, a
 * native tool call, the continuation, error shapes and telemetry. It stops what
 * it started unless --keep is passed.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const port = Number(process.env.SMOKE_PORT || 8097);
const key = 'smoke-key';
const model = process.env.SMOKE_MODEL || 'deepai-code-gateway/deepseek-v4.1-flash';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-adapter-smoke-'));
const configFile = path.join(dataDir, 'config.json');
const base = `http://127.0.0.1:${port}`;
const headers = { authorization: 'Bearer ' + key, 'content-type': 'application/json' };
const keep = process.argv.includes('--keep');

const results = [];
const record = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
};

async function request(pathname, options = {}) {
  const response = await fetch(base + pathname, { ...options, headers: { ...headers, ...(options.headers || {}) }, signal: AbortSignal.timeout(options.timeoutMs || 120000) });
  const text = await response.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: response.status, headers: response.headers, text, body };
}

async function alive() {
  try { return (await fetch(base + '/live', { signal: AbortSignal.timeout(800) })).ok; } catch { return false; }
}

async function startServer() {
  const config = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
  if (config.channels?.enabled) {
    try {
      const existing = await fetch(`http://${config.host}:${config.port}/live`, { signal: AbortSignal.timeout(800) });
      if (existing.ok) throw new Error('Stop the main adapter before starting a separate channel smoke test.');
    } catch (error) {
      if (error.message.startsWith('Stop the main adapter')) throw error;
    }
  }
  config.port = port;
  config.apiKey = key;
  config.providers = ['opencode', 'deepai-code-gateway'];
  fs.writeFileSync(configFile, JSON.stringify(config, null, 2));
  const out = fs.openSync(path.join(dataDir, 'server.out.log'), 'a');
  const err = fs.openSync(path.join(dataDir, 'server.err.log'), 'a');
  const child = spawn(process.execPath, [path.join(root, 'server.js')], {
    cwd: root,
    windowsHide: true,
    stdio: ['ignore', out, err],
    env: { ...process.env, OPENCODE_ADAPTER_CONFIG: configFile, OPENCODE_ADAPTER_DATA: dataDir },
  });
  for (let attempt = 0; attempt < 80; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 250));
    if (await alive()) return child;
    if (child.exitCode !== null) break;
  }
  const log = fs.readFileSync(path.join(dataDir, 'server.err.log'), 'utf8');
  throw new Error('the adapter did not start' + (log ? ': ' + log.slice(-500) : ''));
}

async function main() {
  let child = null;
  if (!(await alive())) child = await startServer();
  else console.log('using the adapter already listening on ' + base);

  try {
    const live = await request('/live');
    record('GET /live', live.status === 200 && live.body.ok === true);

    const health = await request('/health');
    record('GET /health', health.status === 200 && health.body.ok === true && typeof health.body.ready === 'boolean',
      `ready=${health.body?.ready} models=${health.body?.models} catalog=${health.body?.catalog?.ok}`);

    const unauthorized = await request('/v1/models', { headers: { authorization: 'Bearer wrong' } });
    record('auth is required', unauthorized.status === 401 && unauthorized.body?.error?.type === 'unauthorized');

    const models = await request('/v1/models');
    const catalogue = models.body?.data || [];
    record('GET /v1/models', models.status === 200 && catalogue.length > 0, `${catalogue.length} models`);
    const declared = catalogue.find(entry => entry.id === model);
    record('requested model is in the catalogue', !!declared, model);

    const unknown = await request('/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'no-such-model', messages: [{ role: 'user', content: 'hi' }] }),
    });
    record('unknown model is rejected', unknown.status === 400 && unknown.body?.error?.type === 'model_unavailable');

    const badJson = await request('/v1/chat/completions', { method: 'POST', body: '{' });
    record('invalid JSON is rejected', badJson.status === 400 && badJson.body?.error?.type === 'invalid_json');

    const streamed = await fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: 'system', content: 'Answer in one short sentence.' }, { role: 'user', content: 'Name the capital of France.' }],
      }),
      signal: AbortSignal.timeout(180000),
    });
    const raw = await streamed.text();
    const frames = raw.split('\n\n').filter(Boolean).map(frame => frame.replace(/^data: /, ''));
    const parsed = frames.filter(frame => frame.startsWith('{')).map(frame => JSON.parse(frame));
    const text = parsed.map(frame => frame.choices?.[0]?.delta?.content || '').join('');
    const usage = parsed.find(frame => frame.usage)?.usage;
    record('streamed answer is SSE', streamed.status === 200 && /text\/event-stream/.test(streamed.headers.get('content-type') || ''));
    record('stream has text deltas', text.length > 0 && !/<\/?[a-z_]+:?/i.test(text), text.slice(0, 80));
    record('stream ends with a finish reason and [DONE]',
      parsed.some(frame => frame.choices?.[0]?.finish_reason) && frames.includes('[DONE]'));
    record('stream reports usage when asked', !!usage && Number.isInteger(usage.total_tokens), usage ? `total=${usage.total_tokens}` : 'no usage');

    const tool = {
      type: 'function',
      function: {
        name: 'get_weather',
        description: 'Get the current weather for a city.',
        parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false },
      },
    };
    const messages = [{ role: 'user', content: 'Use the get_weather tool for Baghdad, then tell me the weather in one sentence.' }];
    const first = await request('/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model, messages, tools: [tool] }) });
    const call = first.body?.choices?.[0]?.message?.tool_calls?.[0];
    record('a client tool is called natively',
      first.status === 200 && first.body?.choices?.[0]?.finish_reason === 'tool_calls' && call?.function?.name === 'get_weather',
      call ? call.function.arguments : JSON.stringify(first.body?.error || {}).slice(0, 120));
    record('the tool call is not executed by OpenCode', !!call && !/STUB|command not found/i.test(JSON.stringify(first.body)));

    if (call) {
      messages.push(first.body.choices[0].message, { role: 'tool', tool_call_id: call.id, content: 'Sunny, 25 C in Baghdad.' });
      const second = await request('/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model, messages, tools: [tool] }) });
      const answer = second.body?.choices?.[0]?.message?.content || '';
      record('the tool result resumes the same turn',
        second.status === 200 && second.body?.choices?.[0]?.finish_reason === 'stop' && /sunny|25/i.test(answer),
        answer.slice(0, 90));

      const dropped = await request('/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({ model, messages: messages.slice(0, 2), tools: [tool] }),
      });
      record('a continuation without its tool result is refused',
        dropped.status === 409 || dropped.status === 400,
        `${dropped.status} ${dropped.body?.error?.type || ''}`);
    }

    const readStream = async body => {
      const response = await fetch(base + '/v1/chat/completions', { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(180000) });
      const raw = await response.text();
      const frames = raw.split('\n\n').filter(Boolean).map(frame => frame.replace(/^data: /, ''));
      const parsed = frames.filter(frame => frame.startsWith('{')).map(frame => JSON.parse(frame));
      return { status: response.status, parsed, frames };
    };

    const streamTools = [{ ...tool }];
    const streamMessages = [{ role: 'user', content: 'Use the get_weather tool for Baghdad, then tell me the weather in one sentence.' }];
    const streamedCall = await readStream({ model, stream: true, messages: streamMessages, tools: streamTools });
    const streamedToolCall = streamedCall.parsed
      .flatMap(frame => frame.choices?.[0]?.delta?.tool_calls || [])
      .find(entry => entry?.function?.name);
    const streamedFinish = streamedCall.parsed.some(frame => frame.choices?.[0]?.finish_reason === 'tool_calls');
    record('a tool call streams as tool_call deltas',
      streamedCall.status === 200 && !!streamedToolCall && streamedFinish && streamedCall.frames.includes('[DONE]'),
      streamedToolCall ? streamedToolCall.function.name : 'no tool delta');

    if (streamedToolCall) {
      const toolID = streamedToolCall.id || 'call_stream_1';
      const args = streamedToolCall.function.arguments || '{}';
      streamMessages.push(
        { role: 'assistant', content: null, tool_calls: [{ id: toolID, type: 'function', function: { name: streamedToolCall.function.name, arguments: args } }] },
        { role: 'tool', tool_call_id: toolID, content: 'Sunny, 25 C in Baghdad.' },
      );
      const streamedAnswer = await readStream({ model, stream: true, messages: streamMessages, tools: streamTools });
      const answerText = streamedAnswer.parsed.map(frame => frame.choices?.[0]?.delta?.content || '').join('');
      record('a streamed continuation answers with the tool result',
        streamedAnswer.status === 200 && /sunny|25/i.test(answerText) && streamedAnswer.frames.includes('[DONE]'),
        answerText.slice(0, 90));
    }

    const telemetry = await request('/admin/telemetry');
    record('GET /admin/telemetry', telemetry.status === 200 && telemetry.body.requests > 0,
      `requests=${telemetry.body?.requests} tokens=${telemetry.body?.totalTokens} tps=${Object.keys(telemetry.body?.speeds || {}).length}`);

    const responses = await request('/v1/responses', { method: 'POST', body: JSON.stringify({ model, input: 'hi' }) });
    record('POST /v1/responses says what is supported', responses.status === 501 && responses.body?.error?.type === 'unsupported_endpoint');
  } finally {
    if (child && !keep) {
      const state = (() => { try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')); } catch { return null; } })();
      try { await request('/admin/shutdown', { method: 'POST' }); } catch {}
      for (let attempt = 0; attempt < 20; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 250));
        if (!(await alive())) break;
      }
      if (await alive() && state?.pid) {
        try { process.kill(state.pid); } catch {}
      }
    }
  }

  const failed = results.filter(result => !result.ok);
  console.log('');
  console.log(`${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) process.exitCode = 1;
}

main().catch(error => { console.error('SMOKE FAILED:', error.message); process.exitCode = 1; });
