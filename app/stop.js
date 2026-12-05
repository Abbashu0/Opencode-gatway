'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = __dirname;
const data = process.env.OPENCODE_ADAPTER_DATA || path.join(root, 'data');
const config = require(process.env.OPENCODE_ADAPTER_CONFIG || path.join(root, 'config.json'));
const base = `http://${config.host}:${config.port}`;

async function alive() {
  try { return (await fetch(base + '/live', { signal: AbortSignal.timeout(1000) })).ok; } catch { return false; }
}

function commandLineOf(pid) {
  try {
    if (process.platform === 'darwin') {
      return execFileSync('ps', ['-p', String(Number(pid)), '-o', 'command='], { encoding: 'utf8', timeout: 15000 }).trim();
    }
    const script = `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`;
    return execFileSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 15000 }).trim();
  } catch { return ''; }
}

async function main() {
  fs.mkdirSync(data,{recursive:true});
  fs.writeFileSync(path.join(data,'adapter-stop.requested'),String(Date.now()),{mode:0o600});
  if (!(await alive())) {
    console.log('Adapter is not running.');
    cleanupState();
    return;
  }
  try {
    await fetch(base + '/admin/shutdown', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + config.apiKey },
      signal: AbortSignal.timeout(5000),
    });
  } catch {}
  for (let attempt = 0; attempt < 20; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 250));
    if (!(await alive())) break;
  }
  if (await alive()) {
    const state = readState();
    const pid = state?.pid;
    const command = pid ? commandLineOf(pid) : '';
    if (pid && /node(\.exe)?/i.test(command) && command.toLowerCase().includes(path.join(root, 'server.js').toLowerCase())) {
      console.log(`Shutdown route did not stop the adapter; stopping verified PID ${pid}.`);
      try {
        if (process.platform === 'darwin') process.kill(pid, 'SIGTERM');
        else execFileSync('taskkill', ['/PID', String(pid), '/F'], { windowsHide: true, timeout: 15000 });
      } catch {}
    } else {
      console.error('The adapter is still running and its PID could not be verified. Stop it manually.');
      process.exitCode = 1;
      return;
    }
    for (let attempt = 0; attempt < 20; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 250));
      if (!(await alive())) break;
    }
  }
  if (await alive()) {
    console.error('The adapter is still listening.');
    process.exitCode = 1;
    return;
  }
  cleanupState();
  console.log('Adapter stopped.');
}

function readState() {
  try { return JSON.parse(fs.readFileSync(path.join(data, 'state.json'), 'utf8')); } catch { return null; }
}
function cleanupState() {
  try { fs.rmSync(path.join(data, 'state.json'), { force: true }); } catch {}
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
