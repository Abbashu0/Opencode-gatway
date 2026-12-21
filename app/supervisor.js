'use strict';
/*
 * Keeps server.js running. start.js launches this file in the background
 * instead of server.js.
 *
 *   - An exit after an explicit stop (stop.js writes adapter-stop.requested,
 *     /admin/shutdown exits with code 0) ends the supervisor too.
 *   - Any other exit is logged with its real code or signal and restarted
 *     after a growing delay (1 s, 2 s, 4 s ... 30 s). A run that lasted five
 *     minutes resets the delay. Eight quick failures in a row stop retrying,
 *     so a broken install cannot loop forever.
 *   - When the port is already served by another gateway (EADDRINUSE), the
 *     supervisor leaves it alone and exits.
 *
 * A native crash or an OS kill skips server.js's own exit handlers, so this
 * log line is the only record of how the process ended.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = __dirname;
const data = process.env.OPENCODE_ADAPTER_DATA || path.join(root, 'data');
const config = require(process.env.OPENCODE_ADAPTER_CONFIG || path.join(root, 'config.json'));
const base = `http://${config.host}:${config.port}`;
const stopMarker = path.join(data, 'adapter-stop.requested');
const logFile = path.join(data, 'adapter.log');
fs.mkdirSync(data, { recursive: true });

const log = line => { try { fs.appendFileSync(logFile, `${new Date().toISOString()}  supervisor: ${line}\n`); } catch {} };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function live() {
  try { return (await fetch(base + '/live', { signal: AbortSignal.timeout(1500) })).ok; } catch { return false; }
}

const MAX_QUICK_FAILURES = 8;
const STABLE_MS = 5 * 60000;
let child = null;
let stopping = false;

function run() {
  return new Promise(resolve => {
    const startedAt = Date.now();
    child = spawn(process.execPath, [path.join(root, 'server.js')], { cwd: root, env: process.env, windowsHide: true, stdio: 'inherit' });
    child.once('error', () => resolve({ code: null, signal: 'spawn_error', ranMs: Date.now() - startedAt }));
    child.once('exit', (code, signal) => resolve({ code, signal, ranMs: Date.now() - startedAt }));
  });
}

async function main() {
  let quick = 0;
  log(`started pid=${process.pid}`);
  for (;;) {
    const { code, signal, ranMs } = await run();
    child = null;
    const how = `code=${code ?? 'none'} signal=${signal ?? 'none'} after ${Math.round(ranMs / 1000)}s`;
    if (stopping || fs.existsSync(stopMarker) || code === 0) { log(`gateway stopped (${how}); not restarting`); return; }
    if (await live()) { log(`gateway exited (${how}) but another process serves ${base}; not restarting`); return; }
    quick = ranMs >= STABLE_MS ? 1 : quick + 1;
    if (quick > MAX_QUICK_FAILURES) { log(`gateway exited (${how}); ${MAX_QUICK_FAILURES} quick failures in a row, giving up`); process.exitCode = 1; return; }
    const wait = Math.min(30000, 1000 * 2 ** (quick - 1));
    log(`gateway exited unexpectedly (${how}); restarting in ${Math.round(wait / 1000)}s`);
    await delay(wait);
    if (stopping || fs.existsSync(stopMarker)) { log('stop requested during restart delay; not restarting'); return; }
  }
}

for (const name of ['SIGINT', 'SIGTERM']) {
  process.on(name, () => { stopping = true; try { child?.kill(name); } catch {} });
}
main().catch(error => { log('failed: ' + String(error?.message || error).slice(0, 200)); process.exitCode = 1; });
