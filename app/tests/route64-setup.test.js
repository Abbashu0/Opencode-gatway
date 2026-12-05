'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

test('a failed replacement preserves the previously configured tunnel', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-setup-test-'));
  try {
    const data = path.join(dir, 'data'), existing = path.join(data, 'route64');
    fs.mkdirSync(existing, { recursive: true });
    const template = path.join(existing, 'template.conf'), settings = path.join(data, 'settings.json');
    fs.writeFileSync(template, 'previous working template');
    fs.writeFileSync(settings, '{"channelsEnabled":true}');
    const key = 'A'.repeat(43) + '=';
    const input = path.join(dir, 'candidate.conf'), binary = path.join(dir, 'invalid-wireproxy');
    fs.writeFileSync(input, '[Interface]\nAddress = 2001:db8:1100:7c01::2/56\nPrivateKey = ' + key + '\n[Peer]\nPublicKey = ' + key + '\nEndpoint = 127.0.0.1:4444\n');
    fs.writeFileSync(binary, 'not an executable');
    if (process.platform !== 'win32') fs.chmodSync(binary, 0o700);
    const env = { ...process.env, OPENCODE_ADAPTER_DATA: data, OPENCODE_WIREPROXY: binary };
    await assert.rejects(promisify(execFile)(process.execPath, [path.join(__dirname, '../tools/setup-route64.js'), input, '--force'], { env, timeout: 15000 }));
    assert.equal(fs.readFileSync(template, 'utf8'), 'previous working template');
    assert.equal(fs.readFileSync(settings, 'utf8'), '{"channelsEnabled":true}');
    assert.deepEqual(fs.readdirSync(data).sort(), ['route64', 'settings.json']);
  } finally {
    const resolved = fs.realpathSync(dir);
    if (path.dirname(resolved) !== fs.realpathSync(os.tmpdir()) || !path.basename(resolved).startsWith('opencode-setup-test-')) throw Error('Unsafe cleanup');
    fs.rmSync(resolved, { recursive: true, force: true });
  }
});
