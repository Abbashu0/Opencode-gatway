'use strict';
/*
 * Offline tests for the executable probe in lib/models.js.
 *
 * An npm install whose postinstall was skipped leaves a tiny stub at
 * bin\opencode.exe. Windows refuses to run it and Node reports the spawn error
 * as UNKNOWN, which is exactly what a broken install shows as its catalogue
 * reason. The resolver must skip that stub instead of using it.
 *
 *   node --test tests/
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createCatalog } = require('../lib/models');

const win = process.platform === 'win32';

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-probe-'));
  const appData = path.join(root, 'roaming');
  const localAppData = path.join(root, 'local');
  const stubDir = path.join(appData, 'npm', 'node_modules', '@opencode', 'cli', 'bin');
  const realDir = path.join(localAppData, 'Programs', 'opencode');
  fs.mkdirSync(stubDir, { recursive: true });
  fs.mkdirSync(realDir, { recursive: true });
  // Same shape as the npm placeholder: a few bytes that are not a PE image.
  fs.writeFileSync(path.join(stubDir, 'opencode.exe'), '#!/usr/bin/env node\nrequire("x")\n');
  // A real standalone executable that answers --version is enough to count as
  // a working CLI; the node running this test is exactly that.
  fs.copyFileSync(process.execPath, path.join(realDir, 'opencode.exe'));
  return { root, appData, localAppData, stub: path.join(stubDir, 'opencode.exe'), real: path.join(realDir, 'opencode.exe') };
}

function withEnv(values, run) {
  const saved = {};
  for (const key of Object.keys(values)) {
    saved[key] = process.env[key];
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
  try {
    return run();
  } finally {
    for (const key of Object.keys(values)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

test('a stub in APPDATA is skipped when a runnable CLI exists in LOCALAPPDATA', { skip: !win }, () => {
  const box = sandbox();
  try {
    withEnv({ APPDATA: box.appData, LOCALAPPDATA: box.localAppData }, () => {
      const catalog = createCatalog({ models: [], providers: ['opencode'] });
      assert.equal(catalog.executable, box.real);
      assert.equal(catalog.executableSource, 'known');
      assert.match(String(catalog.executableVersion), /^v?\d+\.\d+\.\d+$/);    });
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test('with only a stub present the resolver reports it unverified instead of claiming a version', { skip: !win }, () => {
  const box = sandbox();
  try {
    withEnv({ APPDATA: box.appData, LOCALAPPDATA: box.localAppData, PATH: '' }, () => {
      fs.rmSync(box.real);
      const catalog = createCatalog({ models: [], providers: ['opencode'] });
      assert.equal(catalog.executable, box.stub);
      assert.equal(catalog.executableVersion, null);
      assert.equal(catalog.executableSource, 'fallback');
    });
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test('an explicitly configured executable is used as given', () => {
  const catalog = createCatalog({ executable: 'C:\\tools\\opencode.exe', models: [], providers: ['opencode'] });
  assert.equal(catalog.executable, 'C:\\tools\\opencode.exe');
  assert.equal(catalog.executableSource, 'config');
  assert.equal(catalog.executableVersion, null);
});
