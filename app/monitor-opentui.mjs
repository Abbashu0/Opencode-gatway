import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createCliRenderer, createClipboard, createHostClipboard, createRendererClipboardAdapter } from '@opentui/core';
import { createDashboard } from './lib/opentui-dashboard.mjs';
import { createPowerControl, launchGatewayStarter, shouldRecover } from './lib/monitor-power.mjs';

/*
 * Terminal dashboard for the OpenCode Adapter, in the same shape as the other
 * adapters in this workspace: TODAY / HISTORY / LOGS, click-to-copy connection
 * details, and a model table that says which model is paused and for how long.
 *
 * Read-only: it polls /admin/telemetry with the local key. Closing the monitor
 * never stops the adapter.
 */

const root = path.dirname(fileURLToPath(import.meta.url));
const configPath = process.env.OPENCODE_ADAPTER_CONFIG || path.join(root, 'config.json');
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const data = process.env.OPENCODE_ADAPTER_DATA || path.join(root,'data');
const stopMarker = path.join(data,'adapter-stop.requested');
const base = `http://${config.host}:${config.port}`;
const authorization = `Bearer ${config.apiKey}`;
const shouldStart = process.argv.includes('--start');

let state = {
  host: config.host, port: config.port, ready: false,
  problem: { message: shouldStart ? 'Starting the adapter\u2026' : 'Connecting to the adapter' },
  models: [], events: [],
};

async function snapshot() {
  const response = await fetch(base + '/admin/telemetry', { headers: { authorization }, signal: AbortSignal.timeout(2500) });
  if (!response.ok) throw new Error('Adapter unavailable');
  return { ...(await response.json()), localKey: config.apiKey };
}

async function resetTps() {
  let response;
  try {
    response = await fetch(base + '/admin/reset-tps', { method: 'POST', headers: { authorization }, signal: AbortSignal.timeout(5000) });
  } catch {
    throw new Error('Reset status unknown; check the speeds before retrying.');
  }
  if (!response.ok) {
    let body;
    try { body = await response.json(); } catch {}
    throw new Error(body?.error?.message || 'Could not reset TPS.');
  }
  try { state = await snapshot(); } catch { state = { ...state, speeds: {}, gatewayOffline: true, ready: false, problem: { message: 'Adapter offline; showing cached data' }, active: [] }; }
  return state;
}

/* POST /admin/channels/active: number of Route64 lanes open at once (saved by the gateway). */
async function setActiveChannels(active) {
  let response;
  try { response = await fetch(base + '/admin/channels/active', { method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify({ active }), signal: AbortSignal.timeout(5000) }); }
  catch { throw new Error('The adapter did not answer; is it running?'); }
  if (!response.ok) { let body; try { body = await response.json(); } catch {} throw new Error(body?.error?.message || 'Could not change active channels.'); }
  try { state = await snapshot(); } catch {}
  return state;
}

function startAdapter() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.OPENCODE_ADAPTER_NODE || 'node', [path.join(root, 'start.js'), '--background','--monitor-start'], {
      cwd: root, detached: true, windowsHide: true, stdio: 'ignore',
    });
    child.once('error', () => reject(new Error('Could not start the adapter. Check Node.js and data\\gateway.err.log.')));
    child.once('exit', code => (code === 0 ? resolve() : reject(new Error('Could not start the adapter. Check data\\gateway.err.log.'))));
    child.unref();
  });
}

function runStop(){return new Promise((resolve,reject)=>{const child=spawn(process.env.OPENCODE_ADAPTER_NODE||'node',[path.join(root,'stop.js')],{cwd:root,windowsHide:true,stdio:'ignore'});child.once('error',()=>reject(Error('Could not launch stop command.')));child.once('exit',code=>code===0?resolve():reject(Error('Could not stop adapter. Check logs.')));});}
async function isLive(){try{return (await fetch(base+'/live',{signal:AbortSignal.timeout(1500)})).ok;}catch{return false;}}
const power=createPowerControl({isLive,start:()=>launchGatewayStarter({node:process.env.OPENCODE_ADAPTER_NODE||'node',script:path.join(root,'start.js'),cwd:root}),stop:runStop});

let renderer;
let clipboard;
let timer;
let animation;
let dashboard;
let closed = false;
let startupInProgress = false;
let startupAttempts = 0;
let nextStartupAt = 0;
let powerInProgress = false, powerEpoch = 0;
async function togglePower(){powerInProgress=true;powerEpoch++;try{const running=await power.toggle();if(running){try{state=await snapshot();}catch{state={...state,gatewayOffline:false,ready:false,problem:{type:'startup_in_progress',message:'Adapter started; connecting…'}};}}else state={...state,gatewayOffline:true,ready:false,problem:{type:'adapter_stopped',message:'Adapter stopped'},active:[]};return state;}finally{powerInProgress=false;}}

function close() {
  if (closed) return;
  closed = true;
  clearInterval(timer);
  clearInterval(animation);
  renderer?.destroy();
}

try {
  if (!shouldStart) { try { state = await snapshot(); } catch {} }
  renderer = await createCliRenderer({
    exitOnCtrlC: false,
    screenMode: 'alternate-screen',
    useMouse: true,
    enableMouseMovement: true,
    backgroundColor: '#0b1119',
    targetFps: 30,
    openConsoleOnError: false,
    consoleMode: 'disabled',
  });
  clipboard = createClipboard({ host: createHostClipboard(), terminal: createRendererClipboardAdapter(renderer) });
  const copy = async value => {
    const result = await clipboard.writeText(value, { destination: process.platform === 'win32' ? 'host-only' : 'best-available' });
    if (result.host.status === 'written') return 'written';
    if (result.terminal.status === 'attempted') return 'attempted';
    const fallback = await clipboard.writeText(value, { destination: 'terminal-only' });
    return fallback.terminal.status === 'attempted' ? 'attempted' : 'failed';
  };
  dashboard = createDashboard(renderer, state, { copy, resetTps, togglePower, setActiveChannels });
  renderer.keyInput.on('keypress', key => { if (dashboard.handle(key) === 'quit') close(); });
  process.once('SIGINT', close);
  process.once('SIGTERM', close);

  function requestStartup() {
    if (!shouldStart || startupInProgress || powerInProgress || closed || fs.existsSync(stopMarker)) return;
    startupInProgress = true;
    state = { ...state, problem: { type: 'startup_in_progress', message: 'Starting the adapter\u2026' } };
    dashboard.update(state);
    void startAdapter()
      .catch(error => { if (!closed) state = { ...state, ready: false, gatewayOffline: true, problem: { type: 'startup_failed', message: error.message } }; })
      .finally(() => {
        startupInProgress = false;
        if (state.ready) { startupAttempts = 0; nextStartupAt = 0; }
        else { startupAttempts++; nextStartupAt = Date.now() + Math.min(30000, 1500 * Math.pow(2, Math.min(startupAttempts - 1, 4))); }
        if (!closed) dashboard.update(state);
      });
  }

  let busy = false;
  timer = setInterval(async () => {
    if (busy || powerInProgress) return;
    busy = true; const epoch=powerEpoch;
    try {
      const next=await snapshot(); if(epoch!==powerEpoch)return; state=next;
      if (state.ready) { startupAttempts = 0; nextStartupAt = 0; }
    } catch {
      if(epoch!==powerEpoch)return;
      state = {
        ...state, ready: false, gatewayOffline: true,
        problem: { type: 'gateway_offline', message: 'Adapter unavailable; showing cached data' },
        active: [],
      };
    } finally {
      busy = false;
      if (!closed && !powerInProgress && epoch===powerEpoch) {
        dashboard.update(state);
        if (!state.ready && shouldRecover({enabled:shouldStart,closed,powerBusy:powerInProgress,starting:startupInProgress,stopRequested:fs.existsSync(stopMarker),problem:state.problem?.type,now:Date.now(),nextAttempt:nextStartupAt})) requestStartup();
      }
    }
  }, 1500);

  animation = setInterval(() => { if (!closed && (state.active || []).length) dashboard.update(state); }, 350);
  // The launcher already starts the gateway. Allow it time to bind before the
  // monitor starts its recovery loop, avoiding two concurrent initial starts.
  if (shouldStart) nextStartupAt = Date.now() + 3000;
  await renderer.closed;
  close();
} catch (error) {
  close();
  console.error('OpenTUI monitor could not start:', error.message);
  process.exitCode = 1;
} finally {
  if (clipboard) await clipboard.dispose().catch(() => {});
}
