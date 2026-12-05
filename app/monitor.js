'use strict';
/*
 * Terminal monitor for the OpenCode Adapter.
 *
 * Read-only: it calls /admin/telemetry with the local key and prints it.
 * Closing the monitor never stops the adapter (use stop.command for that).
 */
const path = require('node:path');
const config = require(path.join(__dirname, 'config.json'));
const { estimateBucket, estimateModel, formatCost } = require('./lib/pricing.js');
const base = `http://${config.host}:${config.port}`;
const headers = { authorization: 'Bearer ' + config.apiKey };

const C = { reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m', cyan: '\x1b[36m', green: '\x1b[32m', red: '\x1b[31m', yellow: '\x1b[33m', gray: '\x1b[90m' };
const paint = (code, text) => (process.env.NO_COLOR ? text : code + text + C.reset);
const pad = (value, width) => String(value ?? '').padEnd(width).slice(0, width);
const padStart = (value, width) => String(value ?? '').padStart(width).slice(-width);
const seconds = ms => (ms === null || ms === undefined ? '-' : (ms / 1000).toFixed(1) + 's');
const short = n => (n == null ? '-' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1000 ? (n / 1000).toFixed(1) + 'K' : String(n));
const cacheInfo = bucket => {
  const reported = bucket.cacheReported || 0;
  const known = bucket.cacheKnownPromptTokens || 0;
  const cached = bucket.cachedTokens || 0;
  const prompt = bucket.promptTokens || 0;
  const unknown = Math.max(0, prompt - known);
  return { reported, known, cached, unknown, uncached: Math.max(0, known - cached), hit: reported && known ? (100 * cached / known).toFixed(2) + '%' : '-' };
};

async function fetchState() {
  const response = await fetch(base + '/admin/telemetry', { headers, signal: AbortSignal.timeout(4000) });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return response.json();
}

function render(state) {
  const width = Math.max(72, Math.min(process.stdout.columns || 100, 120));
  const lines = [];
  const title = ` OpenCode Adapter  ${config.host}:${config.port}/v1 `;
  lines.push(paint(C.bold + C.cyan, title + '─'.repeat(Math.max(0, width - title.length))));
  const paused = Object.entries(state.transport.cooldowns || {}).map(([provider, ms]) => `${provider} ${seconds(ms)}`);
  const ready = state.ready ? paint(C.green, 'READY') : paint(C.red, 'NOT READY');
  lines.push(` ${ready}   models ${state.models.length}   active ${state.transport.active}   waiting-for-tool ${state.transport.waitingForTools}   queued ${state.queue.waiting}   paused ${paused.length ? paused.join(', ') : 'none'}`);
  if (state.problem) lines.push(' ' + paint(C.yellow, 'problem: ' + state.problem.message));
  lines.push(` timeouts  hard ${seconds(state.timeouts.hard_ms)}  idle ${seconds(state.timeouts.idle_ms)}  heartbeat ${seconds(state.timeouts.heartbeat_ms)}`);

  lines.push('');
  const today = cacheInfo(state);
  lines.push(' ' + paint(C.bold, 'TODAY') + `   requests ${state.requests}   ok ${state.completed}   errors ${state.failed}   tokens ${state.totalTokens}   est. usd ${formatCost(estimateBucket(state))}` +
    (state.persistenceError ? '   ' + paint(C.red, state.persistenceError) : ''));
  lines.push(' ' + paint(C.gray, `input ${short(state.promptTokens)}   cached ${today.reported ? short(today.cached) : '-'}   uncached ${today.reported ? short(today.uncached) + (today.unknown ? '*' : '') : '-'}   cache hit ${today.hit}   reasoning ${short(state.reasoningTokens)}`));
  lines.push(' ' + paint(C.gray, pad('model', 32) + padStart('req', 5) + padStart('ok', 5) + padStart('fail', 5) + padStart('tokens', 9) + padStart('t/s', 8) + padStart('ttft', 8) + padStart('est.usd', 11) + '  vision  tools'));
  for (const model of state.models) {
    const row = state.perModel?.[model.id] || {};
    const speed = state.speeds?.[model.id];
    const first = state.ttfs?.[model.id];
    lines.push(' ' + pad(model.id, 32) + padStart(row.requests ?? 0, 5) + padStart(row.completed ?? 0, 5) + padStart(row.failed ?? 0, 5) +
      padStart(row.totalTokens ?? 0, 9) + padStart(speed ? '~' + speed.average.toFixed(1) : '-', 8) +
      padStart(first ? seconds(first.average) : '-', 8) + padStart(formatCost(estimateModel(model.id, row)), 11) +
      '  ' + pad(model.vision ? 'yes' : '-', 6) + '  ' + (model.tools === true ? 'native' : model.tools === false ? 'no' : 'unverified'));
  }
  if (!state.models.length) lines.push(' ' + paint(C.red, 'no models: ' + (state.catalog.reason || 'catalogue empty')));
  if (state.catalog && state.catalog.ok === false) {
    lines.push(' ' + paint(C.yellow, `catalogue unavailable (${state.catalog.reason || 'unknown'}): the list above is the declared fallback, not the live OpenCode catalogue`));
    if (state.catalog.executable) lines.push(' ' + paint(C.gray, 'cli: ' + state.catalog.executable + (state.catalog.executableVersion ? ' ' + state.catalog.executableVersion : '')));
  }

  if (state.active?.length) {
    lines.push('');
    lines.push(' ' + paint(C.bold, 'ACTIVE'));
    for (const item of state.active) lines.push(`  ${pad(item.model, 32)} ${item.phase}  ${seconds(Date.now() - item.startedAt)}`);
  }

  lines.push('');
  lines.push(' ' + paint(C.bold, 'RECENT'));
  for (const event of (state.events || []).slice(-8).reverse()) {
    const level = event.level === 'error' ? paint(C.red, 'x') : paint(C.green, '+');
    lines.push(`  ${level} ${new Date(event.at).toLocaleTimeString()}  ${event.text}`);
  }
  lines.push('');
  lines.push(' ' + paint(C.gray, 'Q quit   X twice resets TPS   (the adapter keeps running)'));
  return lines.join('\n') + '\n';
}

async function once() {
  try {
    const state = await fetchState();
    process.stdout.write(render(state));
  } catch (error) {
    console.error('Cannot read the adapter: ' + error.message);
    process.exitCode = 1;
  }
}

function start() {
  let timer = null;
  let resetArmed = 0;
  const draw = async () => {
    try {
      const state = await fetchState();
      if (!process.env.NO_COLOR && process.stdout.isTTY) process.stdout.write('\x1b[2J\x1b[H');
      process.stdout.write(render(state));
    } catch (error) {
      process.stdout.write(`\n${paint(C.red, 'adapter unreachable: ' + error.message)}\n`);
    }
  };
  const stop = () => { clearInterval(timer); if (process.stdin.isTTY) process.stdin.setRawMode(false); process.stdout.write('\n'); process.exit(0); };
  process.stdin.setEncoding('utf8');
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('data', async key => {
      if (key === 'q' || key === 'Q' || key === '\u0003') stop();
      if (key === 'x' || key === 'X') {
        if (Date.now() - resetArmed < 5000) {
          resetArmed = 0;
          try { await fetch(base + '/admin/reset-tps', { method: 'POST', headers }); } catch {}
          draw();
        } else resetArmed = Date.now();
      }
    });
  }
  process.on('SIGINT', stop);
  void draw();
  timer = setInterval(draw, 2000);
}

module.exports = { start, once, fetchState };

if (require.main === module) {
  if (process.argv.includes('--once') || !process.stdout.isTTY) void once(); else start();
}
