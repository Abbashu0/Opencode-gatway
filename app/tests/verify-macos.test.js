'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

test('macOS verification exercises the running channel without disclosing its key', async () => {
  let calls = 0;
  const server = http.createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/live') return res.end(JSON.stringify({ ok: true }));
    if (req.url === '/ready') return res.end(JSON.stringify({ ready: true }));
    if (req.url === '/health') return res.end(JSON.stringify({ catalog: { ok: true, executableVersion: 'test' }, channels: { enabled: true, online: true, rows: [{ calls }] } }));
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'deepseek-v4.1-flash-free' }] }));
    if (req.url !== '/v1/chat/completions') { res.statusCode = 404; return res.end('{}'); }
    let body = ''; for await (const chunk of req) body += chunk;
    const request = JSON.parse(body); calls++;
    if (request.stream) {
      res.setHeader('content-type', 'text/event-stream');
      return res.end('data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: [DONE]\n\n');
    }
    if (request.messages.length === 1) return res.end(JSON.stringify({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'get_weather', arguments: '{}' } }] } }] }));
    return res.end(JSON.stringify({ choices: [{ message: { content: 'Sunny' } }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-verify-test-'));
  try {
    const file = path.join(dir, 'config.json'), secret = 'fixture-secret-do-not-print';
    fs.writeFileSync(file, JSON.stringify({ port: server.address().port, apiKey: secret }));
    const child = spawn(process.execPath, [path.join(__dirname, '../tools/verify-macos.js')], { env: { ...process.env, OPENCODE_ADAPTER_CONFIG: file } });
    let output = ''; child.stdout.on('data', x => output += x); child.stderr.on('data', x => output += x);
    const code = await new Promise(resolve => child.once('exit', resolve));
    assert.equal(code, 0, output);
    assert.match(output, /RESULT: ALL CHECKS PASSED/);
    assert.equal(calls, 3);
    assert.doesNotMatch(output, new RegExp(secret));
  } finally {
    await new Promise(resolve => server.close(resolve));
    const resolved = fs.realpathSync(dir);
    if (path.dirname(resolved) !== fs.realpathSync(os.tmpdir()) || !path.basename(resolved).startsWith('opencode-verify-test-')) throw Error('Unsafe cleanup');
    fs.rmSync(resolved, { recursive: true, force: true });
  }
});
