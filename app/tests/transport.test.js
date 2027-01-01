'use strict';
/*
 * Offline tests: no network, no model calls. The only socket is the bridge's
 * own ephemeral loopback port.
 *
 *   node --test tests/
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { createTransport, validate, localSessionTitle } = require('../lib/transport');
const { normalizeUsage } = require('../lib/telemetry');

/* --------------------------------------------------------------- fixtures */

function fakeChild(run) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new Writable({
    write(_chunk, _encoding, callback) { callback(); },
    final(callback) { callback(); setImmediate(() => run(child)); },
  });
  child.kill = () => { if (!child.killed) { child.killed = true; setImmediate(() => child.emit('exit', 1)); } return true; };
  return child;
}

const tool = {
  type: 'function',
  function: {
    name: 'get_weather',
    description: 'Get the current weather for a city.',
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false },
  },
};

async function harness(transport) {
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    try {
      await transport.complete(JSON.parse(raw), res, 'test');
      if (!res.headersSent) { res.writeHead(502); res.end('{}'); }
    } catch (error) {
      if (!res.headersSent) {
        const headers = { 'content-type': 'application/json' };
        if (error.retryAfter) headers['retry-after'] = String(error.retryAfter);
        res.writeHead(error.status || 500, headers);
        res.end(JSON.stringify({ error: { type: error.type, message: error.message } }));
      } else if (!res.destroyed) res.destroy();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close() { transport.close(); server.closeAllConnections(); server.close(); },
  };
}

const config = {
  runtimeDir: path.resolve(__dirname, '..', 'runtime'),
  executable: 'opencode',
  agent: 'oc-api',
  idleMs: 20000,
  toolWaitMs: 20000,
  heartbeatMs: 5000,
};

function frames(text) {
  return text.split('\n\n').filter(Boolean).map(frame => {
    const data = frame.replace(/^data: /, '').replace(/^: .*$/, '');
    if (!data || data === '[DONE]' || !data.startsWith('{')) return data;
    return JSON.parse(data);
  });
}

const post = (base, body) => fetch(base, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

/* ------------------------------------------------------------ validation */

test('validation rejects what the transport cannot represent honestly', () => {
  const base = { model: 'x-free', messages: [{ role: 'user', content: 'hi' }] };
  assert.throws(() => validate({ ...base, messages: [] }), /non-empty/);
  assert.throws(() => validate({ ...base, n: 2 }), /one completion/);
  assert.throws(() => validate({ ...base, messages: [{ role: 'wizard', content: 'x' }] }), /role/);
  assert.throws(() => validate({ ...base, messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'x' } }] }] }), /Images must be/);
  assert.throws(() => validate({ ...base, tool_choice: 'required' }), /tool_choice/);
  assert.throws(() => validate({ ...base, response_format: { type: 'json_object' } }), /response_format/);
  assert.throws(() => validate({ ...base, max_tokens: 0 }), /maximum output/);
  assert.throws(() => validate({ ...base, tools: [{ type: 'function', function: { name: 'a', parameters: {} } }, { type: 'function', function: { name: 'a', parameters: {} } }] }), /Duplicate/);
  assert.throws(() => validate({ ...base, tools: [{ type: 'function', function: { name: 'bad name', parameters: {} } }] }), /named function/);
  assert.throws(() => validate({ ...base, messages: [{ role: 'tool', tool_call_id: 'missing', content: 'x' }] }), /no matching prior/);
});

test('validation maps the request the way the bridge expects', () => {
  const request = validate({
    model: 'x-free',
    messages: [
      { role: 'system', content: 'Be brief.' },
      { role: 'developer', content: 'Use metric.' },
      { role: 'user', content: 'Hi' },
    ],
    tools: [tool],
    temperature: 0.2,
    top_p: 0.9,
    max_completion_tokens: 100,
    reasoning_effort: 'high',
  });
  assert.deepEqual(request.system, ['Be brief.', 'Use metric.']);
  assert.equal(request.messages.length, 1);
  assert.equal(request.variant, 'high');
  assert.equal(request.options.temperature, 0.2);
  assert.equal(request.options.topP, 0.9);
  assert.equal(request.options.maxTokens, 100);
  assert.match(request.tools[0].wireName, /^client_[0-9a-f]{16}$/);
  assert.equal(request.tools[0].clientName, 'get_weather');
});

const titleMessages = subject => ([
  { role: 'system', content: 'You name conversations so the user can find them later in a list of past sessions.\n\nReply with only the title.' },
  { role: 'user', content: `Here is the first message of the conversation:\n\n<message>\n${subject}\n</message>\n\nReply with only the title.` },
]);

test('session title requests are answered locally without spawning a child', async () => {
  assert.equal(localSessionTitle(titleMessages('What is the weather tool for?')), 'What is the weather tool');
  assert.equal(localSessionTitle([{ role: 'user', content: 'hi' }]), null);
  assert.equal(localSessionTitle([
    { role: 'system', content: 'You name conversations so the user can find them later in a list of past sessions.' },
    { role: 'user', content: 'Reply with only the title.' },
  ]), null);
  let spawned = 0;
  const transport = createTransport({
    ...config,
    spawnImpl: () => { spawned++; return fakeChild(async () => {}); },
  });
  const h = await harness(transport);
  try {
    const stream = await fetch(h.base, { method: 'POST', body: JSON.stringify({ model: 'x-free', stream: true, stream_options: { include_usage: true }, messages: titleMessages('Fix the login timeout bug') }) });
    assert.equal(stream.status, 200);
    const text = await stream.text();
    assert.match(text, /Fix the login timeout bug/);
    assert.match(text, /\[DONE\]/);
    const plain = await fetch(h.base, { method: 'POST', body: JSON.stringify({ model: 'x-free', messages: titleMessages('hello world') }) });
    assert.equal(plain.status, 200);
    const json = await plain.json();
    assert.equal(json.choices[0].message.content, 'Hello world');
    assert.equal(spawned, 0);
  } finally { h.close(); }
});

test('tool wire names carry no client vocabulary', () => {
  const names = ['CreateWorkflow', 'GetWorkflowRun', 'get_weather'];
  const request = validate({
    model: 'x-free',
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'CreateWorkflow', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
    ],
    tools: names.map(name => ({ type: 'function', function: { name, parameters: { type: 'object' } } })),
  });
  for (const tool of request.tools) {
    assert.match(tool.wireName, /^client_[0-9a-f]{16}$/);
    for (const name of names) assert.ok(!tool.wireName.includes(name), `${tool.wireName} must not expose ${name}`);
  }
  assert.equal(new Set(request.tools.map(tool => tool.wireName)).size, names.length);
  assert.equal(request.aliases.find(alias => alias.clientName === 'CreateWorkflow').wireName, request.tools[0].wireName);
});

test('every client tool carries its real name for the bridge contract', () => {
  const request = validate({
    model: 'x-free',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [
      { type: 'function', function: { name: 'EnterPlanMode', description: 'Enter plan mode', parameters: { type: 'object' } } },
      { type: 'function', function: { name: 'ExitPlanMode', description: 'Exit plan mode', parameters: { type: 'object' } } },
      { type: 'function', function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object' } } },
    ],
  });
  for (const tool of request.tools) {
    assert.equal(typeof tool.clientName, 'string');
    assert.ok(tool.clientName.length > 0);
    assert.match(tool.wireName, /^client_[0-9a-f]{16}$/);
    assert.ok(!tool.wireName.includes(tool.clientName));
    assert.ok(tool.description.startsWith(tool.clientName + ':'));
  }
  assert.deepEqual(request.tools.map(tool => tool.clientName), ['EnterPlanMode', 'ExitPlanMode', 'read_file']);
});

test('bridge contract maps each wire name to its client name and forbids placeholder retries', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const plugin = fs.readFileSync(path.join(__dirname, '..', 'runtime', '.opencode', 'plugins', 'client-tools.js'), 'utf8');
  assert.match(plugin, /tool\.wireName \+ ' = ' \+ tool\.clientName/);
  assert.match(plugin, /Tool name map/);
  assert.match(plugin, /do not call the same tool again with placeholder arguments/);
  assert.match(plugin, /Never invent argument values/);
});

test('dropping an orphan tool result cannot fake a matched pair', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const plugin = fs.readFileSync(path.join(__dirname, '..', 'runtime', '.opencode', 'plugins', 'client-tools.js'), 'utf8');
  assert.match(plugin, /if \(!name\) continue;/);
  assert.doesNotMatch(plugin, /Unknown tool result in the conversation/);
});

test('image content survives user and tool messages and invalid images fail explicitly', () => {
  const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } };
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'Look' }, image] },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'call_1', content: [{ type: 'text', text: 'Screenshot' }, image] },
  ];
  assert.deepEqual(validate({ model: 'x-free', messages }).messages, messages);
  assert.throws(() => validate({ model: 'x-free', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/svg+xml;base64,aGVsbG8=' } }] }] }), /Images must be/);
  assert.throws(() => validate({ model: 'x-free', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'http://localhost/image.png' } }] }] }), /Images must be/);
});

test('tool_choice none removes the tools but keeps the conversation valid', () => {
  const request = validate({ model: 'x-free', messages: [{ role: 'user', content: 'hi' }], tools: [tool], tool_choice: 'none' });
  assert.equal(request.tools.length, 0);
});

test('usage is only reported when the provider reported it', () => {
  assert.equal(normalizeUsage(null), null);
  assert.equal(normalizeUsage({}), null);
  assert.deepEqual(normalizeUsage({ input_tokens: 10, output_tokens: 4 }), { prompt: 10, completion: 4, total: 14, reasoning: null, cached: null });
  assert.deepEqual(normalizeUsage({ prompt_tokens: 10, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 8 } }),
    { prompt: 10, completion: 4, total: 14, reasoning: null, cached: 8 });
});

test('a cached prompt is reported as the context the model saw, not the uncached delta', async () => {
  const transport = createTransport({
    ...config,
    spawnImpl: (_exe, _args, options) => fakeChild(async child => {
      const headers = { authorization: 'Bearer ' + options.env.OC_ADAPTER_TOKEN, 'content-type': 'application/json' };
      await fetch(options.env.OC_ADAPTER_BRIDGE + '/config', { headers });
      child.stdout.write(JSON.stringify({
        type: 'step_finish',
        part: { reason: 'stop', tokens: { input: 170, output: 12, reasoning: 0, cache: { read: 37632, write: 0 } } },
      }) + '\n');
      child.stdout.write(JSON.stringify({ type: 'text', part: { text: 'ok' } }) + '\n');
      child.stdout.end();
      child.emit('exit', 0);
    }),
  });
  const h = await harness(transport);
  try {
    const response = await post(h.base, { model: 'x-free', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.usage.prompt_tokens, 37802, 'uncached input plus the prompt cache is the prompt');
    assert.equal(body.usage.prompt_tokens_details.cached_tokens, 37632);
    assert.equal(body.usage.total_tokens, 37814);
  } finally {
    h.close();
  }
});

test('a step reported by the plugin event and by the CLI stdout line is counted once', async () => {
  const transport = createTransport({
    ...config,
    spawnImpl: (_exe, _args, options) => fakeChild(async child => {
      const headers = { authorization: 'Bearer ' + options.env.OC_ADAPTER_TOKEN, 'content-type': 'application/json' };
      await fetch(options.env.OC_ADAPTER_BRIDGE + '/config', { headers });
      // The plugin relays the same step over /event; onEvent() must not merge
      // tokens a second time (measured 2026-12-31: a 3-step tool exchange
      // reported completion 44/66/154 instead of the real 22/33/44).
      await fetch(options.env.OC_ADAPTER_BRIDGE + '/event', {
        method: 'POST', headers,
        body: JSON.stringify({ type: 'session.step.ended', data: { reason: 'stop', tokens: { input: 10, output: 5 } } }),
      });
      child.stdout.write(JSON.stringify({ type: 'step_finish', part: { reason: 'stop', tokens: { input: 10, output: 5 } } }) + '\n');
      child.stdout.write(JSON.stringify({ type: 'text', part: { text: 'ok' } }) + '\n');
      child.stdout.end();
      child.emit('exit', 0);
    }),
  });
  const h = await harness(transport);
  try {
    const response = await post(h.base, { model: 'x-free', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.usage.prompt_tokens, 10, 'not double-counted with the relayed plugin event');
    assert.equal(body.usage.completion_tokens, 5, 'not double-counted with the relayed plugin event');
  } finally {
    h.close();
  }
});

/* -------------------------------------------------------------- transport */

test('a streamed turn is real SSE with deltas, a finish reason and [DONE]', async () => {
  let starts = 0;
  const transport = createTransport({
    ...config,
    spawnImpl: (_exe, _args, options) => {
      starts++;
      return fakeChild(async child => {
        const headers = { authorization: 'Bearer ' + options.env.OC_ADAPTER_TOKEN, 'content-type': 'application/json' };
        await fetch(options.env.OC_ADAPTER_BRIDGE + '/config', { headers });
        for (const delta of ['Hel', 'lo']) {
          await fetch(options.env.OC_ADAPTER_BRIDGE + '/event', {
            method: 'POST', headers,
            body: JSON.stringify({ type: 'session.text.delta', data: { delta } }),
          });
        }
        child.stdout.write(JSON.stringify({ type: 'step_finish', part: { reason: 'stop', tokens: { input: 12, output: 2 } } }) + '\n');
        child.stdout.write(JSON.stringify({ type: 'text', part: { text: 'Hello' } }) + '\n');
        child.stdout.end();
        child.emit('exit', 0);
      });
    },
  });
  const h = await harness(transport);
  try {
    const response = await post(h.base, {
      model: 'x-free',
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: 'user', content: 'Say hello' }],
    });
    const text = await response.text();
    const parsed = frames(text);
    const contents = parsed.filter(frame => frame?.choices?.[0]?.delta?.content).map(frame => frame.choices[0].delta.content).join('');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    assert.equal(contents, 'Hello');
    assert.ok(parsed.some(frame => frame === '[DONE]'));
    assert.ok(parsed.some(frame => frame?.choices?.[0]?.finish_reason === 'stop'));
    const usage = parsed.find(frame => frame?.usage);
    assert.equal(usage.usage.prompt_tokens, 12);
    assert.equal(usage.usage.completion_tokens, 2);
    assert.equal(starts, 1);
  } finally {
    h.close();
  }
});

test('CLI-only reasoning is included once in the streamed response', async () => {
  const transport = createTransport({
    ...config,
    spawnImpl: (_exe, _args, options) => fakeChild(async child => {
      const headers = { authorization: 'Bearer ' + options.env.OC_ADAPTER_TOKEN };
      await fetch(options.env.OC_ADAPTER_BRIDGE + '/config', { headers });
      child.stdout.write(JSON.stringify({ type:'reasoning', part:{ text:'thinking' } }) + '\n');
      child.stdout.write(JSON.stringify({ type:'text', part:{ text:'answer' } }) + '\n');
      child.stdout.write(JSON.stringify({ type:'step_finish', part:{ reason:'stop' } }) + '\n');
      child.stdout.end(); child.emit('exit', 0);
    }),
  });
  const h = await harness(transport);
  try {
    const response = await post(h.base, {model:'x-free',stream:true,messages:[{role:'user',content:'hi'}]});
    const parsed = frames(await response.text());
    assert.equal(parsed.filter(x=>x?.choices?.[0]?.delta?.reasoning_content).map(x=>x.choices[0].delta.reasoning_content).join(''), 'thinking');
    assert.equal(parsed.filter(x=>x?.choices?.[0]?.delta?.content).map(x=>x.choices[0].delta.content).join(''), 'answer');
  } finally { h.close(); }
});

test('a tool call is returned to the client and its result resumes the same child', async () => {
  let starts = 0;
  const transport = createTransport({
    ...config,
    spawnImpl: (_exe, _args, options) => {
      starts++;
      return fakeChild(async child => {
        const headers = { authorization: 'Bearer ' + options.env.OC_ADAPTER_TOKEN, 'content-type': 'application/json' };
        const bridge = await (await fetch(options.env.OC_ADAPTER_BRIDGE + '/config', { headers })).json();
        assert.equal(bridge.tools[0].clientName, 'get_weather');
        assert.equal(bridge.messages.length, 1);
        assert.equal(bridge.keepNative, false, 'a replace-mode request must not keep native tools');
        const reply = await fetch(options.env.OC_ADAPTER_BRIDGE + '/tool', {
          method: 'POST', headers,
          body: JSON.stringify({ id: 'call_1', wire: bridge.tools[0].wireName, input: { city: 'Baghdad' } }),
        });
        assert.equal(reply.status, 200);
        const result = await reply.text();
        child.stdout.write(JSON.stringify({ type: 'text', part: { text: 'Sunny: ' + result } }) + '\n');
        child.stdout.write(JSON.stringify({ type: 'step_finish', part: { reason: 'stop', tokens: { input: 20, output: 5 } } }) + '\n');
        child.stdout.end();
        child.emit('exit', 0);
      });
    },
  });
  const h = await harness(transport);
  try {
    const messages = [{ role: 'user', content: 'Weather?' }];
    let response = await post(h.base, { model: 'x-free', messages, tools: [tool] });
    let body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.choices[0].finish_reason, 'tool_calls');
    const call = body.choices[0].message.tool_calls[0];
    assert.equal(call.function.name, 'get_weather');
    assert.equal(JSON.parse(call.function.arguments).city, 'Baghdad');

    messages.push(body.choices[0].message, { role: 'tool', tool_call_id: call.id, content: '25 C and sunny' });
    response = await post(h.base, { model: 'x-free', messages, tools: [tool] });
    body = await response.json();
    assert.equal(response.status, 200);
    assert.match(body.choices[0].message.content, /25 C and sunny/);
    assert.equal(body.choices[0].finish_reason, 'stop');
    assert.equal(starts, 1);
  } finally {
    h.close();
  }
});

test('a continuation with another tool list or model is answered in a new session', async () => {
  const extra = { type: 'function', function: { name: 'load_skill', parameters: { type: 'object' } } };
  for (const change of [{ tools: [tool, extra] }, { model: 'y-free' }]) {
    const children = [];
    let bridged;
    const transport = createTransport({
      ...config,
      spawnImpl: (_exe, _args, options) => {
        const index = children.length;
        const child = fakeChild(async () => {
          const headers = { authorization: 'Bearer ' + options.env.OC_ADAPTER_TOKEN, 'content-type': 'application/json' };
          const bridge = await (await fetch(options.env.OC_ADAPTER_BRIDGE + '/config', { headers })).json();
          if (index === 0) {
            void fetch(options.env.OC_ADAPTER_BRIDGE + '/tool', {
              method: 'POST', headers,
              body: JSON.stringify({ id: 'call_1', wire: bridge.tools[0].wireName, input: { city: 'Baghdad' } }),
            }).catch(() => {});
            return;
          }
          bridged = bridge;
          child.stdout.write(JSON.stringify({ type: 'text', part: { text: 'Done' } }) + '\n');
          child.stdout.end();
          child.emit('exit', 0);
        });
        children.push(child);
        return child;
      },
    });
    const h = await harness(transport);
    try {
      const messages = [{ role: 'user', content: 'Weather?' }];
      let response = await post(h.base, { model: 'x-free', messages, tools: [tool] });
      const reply = (await response.json()).choices[0].message;
      messages.push(reply, { role: 'tool', tool_call_id: reply.tool_calls[0].id, content: '25 C' });
      response = await post(h.base, { model: 'x-free', messages, tools: [tool], ...change });
      const body = await response.json();
      assert.equal(response.status, 200);
      assert.equal(body.choices[0].message.content, 'Done');
      assert.equal(children.length, 2);
      assert.equal(children[0].killed, true);
      assert.equal(bridged.messages.at(-1).content, '25 C');
      assert.equal(bridged.tools.length, (change.tools || [tool]).length);
    } finally {
      h.close();
    }
  }
});

test('a tool call that streams arrives as streamed tool_call deltas', async () => {
  let starts = 0;
  const transport = createTransport({
    ...config,
    spawnImpl: (_exe, _args, options) => {
      starts++;
      return fakeChild(async child => {
        const headers = { authorization: 'Bearer ' + options.env.OC_ADAPTER_TOKEN, 'content-type': 'application/json' };
        const bridge = await (await fetch(options.env.OC_ADAPTER_BRIDGE + '/config', { headers })).json();
        child.stdout.write(JSON.stringify({ type: 'text', part: { text: 'Checking.' } }) + '\n');
        void fetch(options.env.OC_ADAPTER_BRIDGE + '/tool', {
          method: 'POST', headers,
          body: JSON.stringify({ id: 'call_1', wire: bridge.tools[0].wireName, input: { city: 'Baghdad' } }),
        });
      });
    },
  });
  const h = await harness(transport);
  try {
    const response = await post(h.base, {
      model: 'x-free',
      stream: true,
      messages: [{ role: 'user', content: 'Weather?' }],
      tools: [tool],
    });
    const text = await response.text();
    const parsed = frames(text);
    assert.equal(response.status, 200);
    const content = parsed.filter(frame => frame?.choices?.[0]?.delta?.content).map(frame => frame.choices[0].delta.content).join('');
    assert.match(content, /Checking\./);
    const toolDeltas = parsed.filter(frame => frame?.choices?.[0]?.delta?.tool_calls);
    assert.equal(toolDeltas.length, 1);
    assert.equal(toolDeltas[0].choices[0].delta.tool_calls[0].function.name, 'get_weather');
    assert.ok(parsed.some(frame => frame?.choices?.[0]?.finish_reason === 'tool_calls'));
    assert.ok(parsed.some(frame => frame === '[DONE]'));
    assert.equal(starts, 1);
  } finally {
    h.close();
  }
});

test('a provider rate limit becomes 429 + Retry-After and pauses the adapter', async () => {
  let starts = 0;
  const transport = createTransport({
    ...config,
    cooldownMs: 60000,
    spawnImpl: (_exe, _args, options) => {
      starts++;
      return fakeChild(async child => {
        const headers = { authorization: 'Bearer ' + options.env.OC_ADAPTER_TOKEN, 'content-type': 'application/json' };
        await fetch(options.env.OC_ADAPTER_BRIDGE + '/config', { headers });
        await fetch(options.env.OC_ADAPTER_BRIDGE + '/event', {
          method: 'POST', headers,
          body: JSON.stringify({
            type: 'session.step.failed',
            data: { error: { type: 'provider.free-limit', message: 'Free usage limit reached.', status: 429, retryAfterMs: 60000 } },
          }),
        });
        child.stdout.end();
        child.emit('exit', 0);
      });
    },
  });
  const h = await harness(transport);
  try {
    const body = { model: 'x-free', messages: [{ role: 'user', content: 'hi' }] };
    const first = await post(h.base, body);
    assert.equal(first.status, 429);
    assert.equal(first.headers.get('retry-after'), '60');
    const payload = await first.json();
    assert.equal(payload.error.type, 'quota');

    const second = await post(h.base, body);
    assert.equal(second.status, 429);
    assert.equal((await second.json()).error.type, 'quota');
    assert.equal(starts, 1, 'the paused adapter must not spawn another child');
  } finally {
    h.close();
  }
});

test('the bridge tells the child whether native tools stay', async () => {
  let seen = null;
  const transport = createTransport({
    ...config,
    spawnImpl: (_exe, _args, options) => fakeChild(async child => {
      const headers = { authorization: 'Bearer ' + options.env.OC_ADAPTER_TOKEN, 'content-type': 'application/json' };
      seen = await (await fetch(options.env.OC_ADAPTER_BRIDGE + '/config', { headers })).json();
      child.stdout.write(JSON.stringify({ type: 'text', part: { text: 'ok' } }) + '\n');
      child.stdout.write(JSON.stringify({ type: 'step_finish', part: { reason: 'stop', tokens: { input: 5, output: 1 } } }) + '\n');
      child.stdout.end();
      child.emit('exit', 0);
    }),
  });
  const h = await harness(transport);
  try {
    const response = await post(h.base, {
      model: 'x-free',
      keepNative: true,
      systemMode: 'append',
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(response.status, 200);
    assert.equal(seen.keepNative, true, 'a gated free model must keep OpenCode tools in the request');
    assert.equal(seen.systemMode, 'append');
  } finally {
    h.close();
  }
});

test('the bridge answers /config while a published tool call waits for its result', async () => {
  let seen = null;
  const transport = createTransport({
    ...config,
    spawnImpl: (_exe, _args, options) => fakeChild(async child => {
      const headers = { authorization: 'Bearer ' + options.env.OC_ADAPTER_TOKEN, 'content-type': 'application/json' };
      const first = await (await fetch(options.env.OC_ADAPTER_BRIDGE + '/config', { headers })).json();
      /*
       * Announce a tool call and never answer it: publish() clears
       * job.request, which is exactly the window OpenCode asks /config again
       * for the next model request. This used to throw inside the IPC handler
       * and kill the whole adapter.
       */
      void fetch(options.env.OC_ADAPTER_BRIDGE + '/tool', {
        method: 'POST', headers,
        body: JSON.stringify({ id: 'call_1', wire: first.tools[0].wireName, input: { city: 'Baghdad' } }),
      });
      await new Promise(resolve => setTimeout(resolve, 400));
      const again = await fetch(options.env.OC_ADAPTER_BRIDGE + '/config', { headers });
      const live = await again.json();
      seen = { status: again.status, tools: live.tools?.length };
      child.stdout.end();
      child.emit('exit', 0);
    }),
  });
  const h = await harness(transport);
  try {
    const response = await post(h.base, { model: 'x-free', messages: [{ role: 'user', content: 'Weather?' }], tools: [tool] });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.choices[0].finish_reason, 'tool_calls');
    for (let attempt = 0; attempt < 40 && seen === null; attempt++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(seen, { status: 200, tools: 1 }, 'the waiting turn must still describe its tools and prompt');
  } finally {
    h.close();
  }
});

test('a region block is reported honestly and never paused', async () => {
  let starts = 0;
  const transport = createTransport({
    ...config,
    cooldownMs: 60000,
    spawnImpl: (_exe, _args, options) => {
      starts++;
      return fakeChild(async child => {
        const headers = { authorization: 'Bearer ' + options.env.OC_ADAPTER_TOKEN, 'content-type': 'application/json' };
        await fetch(options.env.OC_ADAPTER_BRIDGE + '/config', { headers });
        await fetch(options.env.OC_ADAPTER_BRIDGE + '/event', {
          method: 'POST', headers,
          body: JSON.stringify({
            type: 'session.step.failed',
            data: { error: { type: 'provider.auth', message: 'This model is not available in your country', status: 403, response: { body: '{"type":"error","error":{"type":"RegionError"}}' } } },
          }),
        });
        child.stdout.end();
        child.emit('exit', 0);
      });
    },
  });
  const h = await harness(transport);
  try {
    const body = { model: 'beam-free', messages: [{ role: 'user', content: 'hi' }] };
    const first = await post(h.base, body);
    assert.equal(first.status, 403);
    const payload = await first.json();
    assert.equal(payload.error.type, 'region_blocked');
    assert.equal(first.headers.get('retry-after'), null, 'a permanent block has no reset time');

    const second = await post(h.base, body);
    assert.equal(second.status, 403);
    assert.equal(starts, 2, 'a region block must not pause the model');
    assert.deepEqual(transport.status().cooldowns, {});
  } finally {
    h.close();
  }
});

test('the bridge rejects a job token it did not issue', async () => {
  let captured = null;
  const transport = createTransport({
    ...config,
    spawnImpl: (_exe, _args, options) => {
      captured = options.env.OC_ADAPTER_BRIDGE;
      return fakeChild(async child => {
        const good = { authorization: 'Bearer ' + options.env.OC_ADAPTER_TOKEN, 'content-type': 'application/json' };
        await fetch(options.env.OC_ADAPTER_BRIDGE + '/config', { headers: good });
        const response = await fetch(options.env.OC_ADAPTER_BRIDGE + '/config', {
          headers: { ...good, authorization: 'Bearer not-the-token' },
        });
        child.stdout.write(JSON.stringify({ type: 'text', part: { text: 'status ' + response.status } }) + '\n');
        child.stdout.end();
        child.emit('exit', 0);
      });
    },
  });
  const h = await harness(transport);
  try {
    const response = await post(h.base, { model: 'x-free', messages: [{ role: 'user', content: 'hi' }] });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.match(body.choices[0].message.content, /status 403/);
    assert.match(captured, /^http:\/\/127\.0\.0\.1:\d+$/);
  } finally {
    h.close();
  }
});

test('the child never inherits the shell cwd variables or another project directory', async () => {
  let seen = null;
  const restore = {};
  for (const key of ['PWD', 'OLDPWD', 'INIT_CWD']) {
    restore[key] = process.env[key];
    process.env[key] = path.resolve(__dirname, '..');
  }
  const transport = createTransport({
    ...config,
    spawnImpl: (_exe, _args, options) => {
      seen = options;
      return fakeChild(async child => {
        const headers = { authorization: 'Bearer ' + options.env.OC_ADAPTER_TOKEN, 'content-type': 'application/json' };
        await fetch(options.env.OC_ADAPTER_BRIDGE + '/config', { headers });
        child.stdout.write(JSON.stringify({ type: 'text', part: { text: 'ok' } }) + '\n');
        child.stdout.end();
        child.emit('exit', 0);
      });
    },
  });
  const h = await harness(transport);
  try {
    const response = await post(h.base, { model: 'x-free', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(response.status, 200);
    assert.equal(seen.cwd, config.runtimeDir);
    for (const key of ['PWD', 'OLDPWD', 'INIT_CWD']) {
      assert.equal(seen.env[key], undefined, `${key} must not reach the child: OpenCode resolves its project from it`);
    }
    assert.equal(seen.env.OC_ADAPTER_BRIDGE.includes('127.0.0.1'), true);
  } finally {
    for (const [key, value] of Object.entries(restore)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    h.close();
  }
});

test('a child that never loads the plugin reports a plugin failure, not an empty answer', async () => {
  const transport = createTransport({
    ...config,
    spawnImpl: () => fakeChild(async child => {
      child.stderr.write('plugin not found\n');
      child.emit('exit', 1);
    }),
  });
  const h = await harness(transport);
  try {
    const response = await post(h.base, { model: 'x-free', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(response.status, 502);
    const body = await response.json();
    assert.equal(body.error.type, 'plugin_unavailable');
    assert.match(body.error.message, /plugin not found/);
  } finally {
    h.close();
  }
});
test('channel metrics count the initial request and a tool continuation separately', async () => {
  const observed={calls:[],usage:[]};
  const channel={async acquire(){return {id:4,proxy:'http://127.0.0.1:51004',release(){}}},recordCall(id){observed.calls.push(id)},recordUsage(id,total){observed.usage.push({id,total})}};
  const t=createTransport({...config,channels:channel,spawnImpl:(_exe,_args,options)=>fakeChild(async child=>{
    const headers={authorization:'Bearer '+options.env.OC_ADAPTER_TOKEN,'content-type':'application/json'};
    const bridge=await(await fetch(options.env.OC_ADAPTER_BRIDGE+'/config',{headers})).json();
    child.stdout.write(JSON.stringify({type:'step_finish',part:{reason:'tool_calls',tokens:{input:10,output:2}}})+'\n');
    await fetch(options.env.OC_ADAPTER_BRIDGE+'/tool',{method:'POST',headers,body:JSON.stringify({id:'call_metrics',wire:bridge.tools[0].wireName,input:{city:'Baghdad'}})});
    child.stdout.write(JSON.stringify({type:'step_finish',part:{reason:'stop',tokens:{input:20,output:3}}})+'\n');
    child.stdout.write(JSON.stringify({type:'text',part:{text:'done'}})+'\n');child.stdout.end();child.emit('exit',0);
  })});
  const h=await harness(t);
  try {const messages=[{role:'user',content:'Weather?'}];let response=await post(h.base,{model:'x-free',providerID:'opencode',messages,tools:[tool]});let result=await response.json();const msg=result.choices[0].message;messages.push(msg,{role:'tool',tool_call_id:msg.tool_calls[0].id,content:'sunny'});response=await post(h.base,{model:'x-free',providerID:'opencode',messages,tools:[tool]});assert.equal(response.status,200);await response.json();assert.deepEqual(observed.calls,[4,4]);assert.deepEqual(observed.usage,[{id:4,total:12},{id:4,total:23}]);}finally{h.close()}
});

test('OPENCODE_DEBUG_HISTORY writes content-free request and response lines, and nothing when unset', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const { createHistoryDebug } = require('../lib/history-debug');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-history-debug-'));
  const file = path.join(dir, 'history-debug.log');
  const off = path.join(dir, 'off.log');
  assert.equal(createHistoryDebug(off, {}), null, 'disabled unless the variable is exactly 1');
  let starts = 0;
  const run = historyDebug => createTransport({
    ...config,
    historyDebug,
    spawnImpl: (_exe, _args, options) => {
      starts++;
      return fakeChild(async child => {
        const headers = { authorization: 'Bearer ' + options.env.OC_ADAPTER_TOKEN, 'content-type': 'application/json' };
        const bridge = await (await fetch(options.env.OC_ADAPTER_BRIDGE + '/config', { headers })).json();
        const reply = await fetch(options.env.OC_ADAPTER_BRIDGE + '/tool', {
          method: 'POST', headers,
          body: JSON.stringify({ id: 'call_h' + starts, wire: bridge.tools[0].wireName, input: { city: 'Baghdad' } }),
        });
        const result = await reply.text();
        child.stdout.write(JSON.stringify({ type: 'text', part: { text: 'Sunny: ' + result } }) + '\n');
        child.stdout.write(JSON.stringify({ type: 'step_finish', part: { reason: 'stop', tokens: { input: 20, output: 5, cache: { read: 100, write: 0 } } } }) + '\n');
        child.stdout.end();
        child.emit('exit', 0);
      });
    },
  });
  const h = await harness(run(createHistoryDebug(file, { OPENCODE_DEBUG_HISTORY: '1' })));
  try {
    const messages = [{ role: 'system', content: 'SECRET-SYSTEM' }, { role: 'user', content: 'SECRET-QUESTION' }];
    let body = await (await post(h.base, { model: 'x-free', messages, tools: [tool] })).json();
    messages.push(body.choices[0].message, { role: 'tool', tool_call_id: body.choices[0].message.tool_calls[0].id, content: 'SECRET-RESULT' });
    body = await (await post(h.base, { model: 'x-free', messages, tools: [tool] })).json();
    assert.equal(body.choices[0].finish_reason, 'stop');
  } finally {
    h.close();
  }
  const text = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /SECRET-/, 'message content is never logged');
  const lines = text.trim().split('\n').map(line => JSON.parse(line));
  const requests = lines.filter(line => line.event === 'request');
  const responses = lines.filter(line => line.event === 'response');
  assert.equal(requests.length, 2);
  assert.equal(responses.length, 2);
  assert.equal(requests[0].routed, 'new_job');
  assert.equal(requests[0].head_same_as_previous, 'n/a');
  assert.equal(requests[1].routed, 'continuation');
  assert.equal(requests[1].head_same_as_previous, false, 'head grew from 2 to 3 hashed messages');
  assert.equal(requests[1].roles, 's u a t');
  assert.equal(requests[1].messages, 4);
  for (const key of ['ts', 'requestId', 'model', 'stream', 'body_bytes', 'chars_by_role', 'chars_total', 'est_prompt_tokens', 'largest', 'last3']) {
    assert.ok(key in requests[1], key);
  }
  assert.equal(requests[1].chars_by_role.user, 'SECRET-QUESTION'.length);
  assert.equal(requests[1].est_prompt_tokens, Math.round(requests[1].chars_total / 4));
  assert.equal(requests[1].last3.length, 3);
  assert.deepEqual(Object.keys(requests[1].largest[0]).sort(), ['chars', 'index', 'role']);
  assert.equal(responses[0].finish_reason, 'tool_calls');
  assert.equal(responses[1].finish_reason, 'stop');
  assert.equal(responses[1].prompt_tokens, 120);
  assert.equal(responses[1].cached_tokens, 100);
  assert.equal(responses[1].completion_tokens, 5);
  assert.equal(responses[1].total_tokens, 125);

  const h2 = await harness(run(createHistoryDebug(off, {})));
  try {
    const response = await post(h2.base, { model: 'x-free', messages: [{ role: 'user', content: 'hi' }], tools: [tool] });
    assert.equal(response.status, 200);
    await response.json();
  } finally {
    h2.close();
  }
  assert.equal(fs.existsSync(off), false, 'nothing is written when the variable is unset');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the search tail keeps each result with its call', () => {
  const plugin = require('node:fs').readFileSync(path.join(__dirname, '..', 'runtime', '.opencode', 'plugins', 'client-tools.js'), 'utf8');
  const source = plugin.slice(plugin.indexOf('const partTool'), plugin.indexOf('const RELAYED'));
  const searchTail = new Function('SEARCH_TOOL', source + 'return searchTail;')('gateway_web_search');
  const call = { role: 'assistant', content: [{ type: 'tool-call', id: 'call_s', name: 'gateway_web_search' }] };
  const result = { role: 'tool', content: [{ type: 'tool-result', id: 'call_s', name: 'gateway_web_search' }] };
  assert.deepEqual(searchTail([call, result]), [call, result]);
  assert.deepEqual(searchTail([call, result, result]), [call, result]);
});
