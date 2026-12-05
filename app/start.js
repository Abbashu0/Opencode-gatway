'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const root = __dirname;
const data = process.env.OPENCODE_ADAPTER_DATA || path.join(root, 'data');
const config = require(process.env.OPENCODE_ADAPTER_CONFIG || path.join(root, 'config.json'));
const base = `http://${config.host}:${config.port}`;
fs.mkdirSync(data, { recursive: true });

async function live() {
  try {
    const response = await fetch(base + '/live', { signal: AbortSignal.timeout(1200) });
    return response.ok;
  } catch { return false; }
}

async function main() {
  const stopMarker=path.join(data,'adapter-stop.requested');
  if(process.argv.includes('--monitor-start')) { if(fs.existsSync(stopMarker))return; }
  else try{fs.rmSync(stopMarker,{force:true});}catch{}
  const background = process.argv.includes('--background') || process.argv.includes('/bg');
  if (await live()) {
    console.log('Adapter already running.');
  } else {
    const out = fs.openSync(path.join(data, 'gateway.out.log'), 'a');
    const err = fs.openSync(path.join(data, 'gateway.err.log'), 'a');
    const child = spawn(process.execPath, [path.join(root, 'server.js')], {
      cwd: root,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', out, err],
    });
    child.unref();
    fs.closeSync(out);
    fs.closeSync(err);
    for (let attempt = 0; attempt < 40; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 250));
      if (await live()) break;
    }
    if (!(await live())) {
      console.error('The adapter did not start. See data\\gateway.err.log');
      process.exitCode = 1;
      return;
    }
    console.log(`Adapter started on ${base}/v1`);
  }

  if (background) {
    let health = await readHealth();
    for (let attempt = 0; attempt < 48 && health && !health.ready && health.problem?.message === 'Starting Route64 channel'; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 250));
      health = await readHealth();
    }
    if (health) {
      console.log(`ready: ${health.ready}  models: ${health.models}  catalog: ${health.catalog.ok ? 'ok' : health.catalog.reason}`);
      if (health.problem) console.log(`problem: ${health.problem.message}`);
    }
    return;
  }

  /*
   * Prefer the OpenTUI dashboard (the same one start.cmd runs through Bun) and
   * fall back to the plain terminal view when Bun or a terminal is missing.
   */
  const bun = [
    path.join(root, 'node_modules', '@oven', 'bun-windows-x64', 'bin', 'bun.exe'),
    path.join(root, 'node_modules', '@oven', 'bun-windows-aarch64', 'bin', 'bun.exe'),
    path.join(root, 'node_modules', '.bin', 'bun'),
    ...(process.platform === 'darwin' ? (process.env.PATH || '').split(path.delimiter).filter(Boolean).map(dir => path.join(dir, 'bun')) : []),
  ].find(candidate => fs.existsSync(candidate) && spawnSync(candidate, [path.join(root, 'lib', 'bun-version.cjs')], { stdio: 'ignore', windowsHide: true, timeout: 5000 }).status === 0);
  if (process.stdout.isTTY) {
    if (bun) {
      const child = spawn(bun, [path.join(root, 'monitor-opentui.mjs')], { cwd: root, stdio: 'inherit' });
      child.once('exit', code => { process.exitCode = code === 0 ? 0 : 1; });
      return;
    }
    require('./monitor').start();
    return;
  }
  const health = await readHealth();
  if (health) console.log(`ready: ${health.ready}  models: ${health.models}`);
  require('./monitor').once();
}

async function readHealth() {
  try {
    return await (await fetch(base + '/health', { headers: { authorization: 'Bearer ' + config.apiKey }, signal: AbortSignal.timeout(5000) })).json();
  } catch { return null; }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
