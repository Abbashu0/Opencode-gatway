'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

test('background startup output does not overwrite the dashboard console', { skip: process.platform !== 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-start-console-'));
  try {
    fs.mkdirSync(path.join(dir, 'data'));
    fs.writeFileSync(path.join(dir, 'data', 'install-ready'), 'ready');
    fs.copyFileSync(path.join(__dirname, '..', 'start.cmd'), path.join(dir, 'start.cmd'));
    fs.writeFileSync(path.join(dir, 'server.js'), '');
    fs.writeFileSync(path.join(dir, 'start.js'), "setTimeout(() => { console.log('STARTER_SENTINEL'); console.error('STARTER_ERROR_SENTINEL'); }, 100);\n");
    fs.writeFileSync(path.join(dir, 'monitor.js'), "console.log('DASHBOARD_SENTINEL'); setTimeout(() => {}, 1200);\n");
    const { stdout, stderr } = await promisify(execFile)('cmd.exe', ['/d', '/c', path.join(dir, 'start.cmd')], { cwd: dir, timeout: 10000 });
    assert.match(stdout, /DASHBOARD_SENTINEL/);
    assert.doesNotMatch(stdout + stderr, /STARTER_(?:ERROR_)?SENTINEL/);
    const log = fs.readFileSync(path.join(dir, 'data', 'startup.log'), 'utf8');
    assert.match(log, /STARTER_SENTINEL/);
    assert.match(log, /STARTER_ERROR_SENTINEL/);
  } finally {
    const resolved = fs.realpathSync(dir);
    const tempRoot = fs.realpathSync(os.tmpdir()) + path.sep;
    if (!resolved.startsWith(tempRoot) || !path.basename(resolved).startsWith('opencode-start-console-')) throw new Error('Unsafe temporary directory');
    fs.rmSync(resolved, { recursive: true, force: true });
  }
});
