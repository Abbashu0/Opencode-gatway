'use strict';
/*
 * OpenCode Adapter - a local OpenAI-compatible endpoint backed by this
 * machine's own OpenCode installation.
 *
 *   client  ->  :8095  (OpenAI chat completions, SSE, native tool calls)
 *           ->  one `opencode run --standalone` child per conversation
 *           ->  bridge plugin: client tools, client prompt, client messages
 *           ->  the model
 *
 * The adapter never executes a tool, never invents token usage, and never
 * retries into a rate limit. A tool call is returned to the client; the
 * client runs it and sends the result back, and that result resumes the same
 * OpenCode turn.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { createTelemetry, StreamUsageObserver } = require('./lib/telemetry');
const { createTransport, describeWait, containsImages } = require('./lib/transport');
const { createHistoryDebug } = require('./lib/history-debug');
const { createCatalog, promptPolicy } = require('./lib/models');
const { capVariant } = require('./lib/variant');
const { resolveRuntimeDir, seedRuntime } = require('./lib/runtime');
const { ChannelManager } = require('./lib/channels');
const { createLaneGate } = require('./lib/lane-gate');

const root = __dirname;
const config = require(process.env.OPENCODE_ADAPTER_CONFIG || path.join(root, 'config.json'));
if (config.host !== '127.0.0.1') throw new Error('This adapter must bind to 127.0.0.1.');
if (typeof config.apiKey !== 'string' || !config.apiKey) throw new Error('config.apiKey is required.');
const dataDir = process.env.OPENCODE_ADAPTER_DATA || path.join(root, 'data');
try {
  const local = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
  if (typeof local.channelsEnabled === 'boolean') config.channels = { ...config.channels, enabled: local.channelsEnabled };
  if (Number.isSafeInteger(local.activeChannels)) config.channels = { ...config.channels, active: local.activeChannels };
} catch (error) { if (error.code !== 'ENOENT') throw new Error('Local settings are unreadable; refusing to start.'); }
const logFile = path.join(dataDir, 'adapter.log');
function saveSettings(patch) {
  const file = path.join(dataDir, 'settings.json');
  let current = {};
  try { current = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (error) { if (error.code !== 'ENOENT') throw failure(503, 'settings_unreadable', 'data/settings.json is unreadable; it was not changed.'); }
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ ...current, ...patch }, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}
const stateFile = path.join(dataDir, 'state.json');
fs.mkdirSync(dataDir, { recursive: true });

const log = (line) => {
  const stamp = new Date().toISOString();
  try { fs.appendFileSync(logFile, `${stamp}  ${line}\n`); } catch {}
  if (process.stdout.isTTY || process.env.OPENCODE_ADAPTER_VERBOSE === '1') console.log(line);
};
// Keep a bounded, content-free diagnostic when Node exits or crashes. An OS
// force-kill cannot run these handlers and is reported as an unclean exit.
process.on('uncaughtExceptionMonitor', error => {
  const code = /^[A-Za-z0-9_.-]{1,48}$/.test(String(error?.code||'')) ? error.code : 'unknown';
  log(`fatal exception code=${code} name=${String(error?.name||'Error').replace(/[^A-Za-z0-9_.-]/g,'').slice(0,48)}`);
});
// Log an unhandled promise rejection instead of letting it end the gateway.
process.on('unhandledRejection', error => {
  const code = /^[A-Za-z0-9_.-]{1,48}$/.test(String(error?.code||'')) ? error.code : 'unknown';
  log(`unhandled rejection code=${code} name=${String(error?.name||'Error').replace(/[^A-Za-z0-9_.-]/g,'').slice(0,48)}`);
});
process.on('exit', code => log(`process exit code=${Number.isInteger(code)?code:'unknown'}`));
try { if (fs.statSync(logFile).size > 5 * 1024 * 1024) fs.truncateSync(logFile, 0); } catch {}

const telemetry = createTelemetry(path.join(dataDir, 'usage.json'));
let channels=null,channelStartupError=null;
if(config.channels?.enabled){try{channels=new ChannelManager({dir:process.env.OPENCODE_CHANNELS_DIR||path.join(dataDir,'route64'),total:config.channels.total||256,baseIndex:config.channels.baseIndex??1,active:config.channels.active??1,log});void channels.start().catch(e=>{channelStartupError=e.message;log('Channel startup failed: '+e.message)});}catch(e){channelStartupError=e.message;log('Channel configuration failed: '+e.message);}}

const catalog = createCatalog(config, log);
const startedAt = Date.now();

/*
 * The child process runs with its own directory as the working directory, so
 * this workspace's AGENTS.md, rules and OpenCode config never reach a client's
 * request. The repository keeps the editable copy; it is seeded into a private
 * directory outside the workspace before use.
 */
const runtimeDir = seedRuntime(path.resolve(root, config.runtime || 'runtime'), resolveRuntimeDir(root, config.runtime));

const failure = (status, type, message, extra) => Object.assign(new Error(message), { status, type }, extra);

/*
 * Running turns scale with the open Route64 lanes: `channels.perChannel`
 * (default 5) per ACTIVE CHANNEL, so 4 lanes run 20 turns and the rest queue.
 * Without channels, maxConcurrent applies.
 */
const perChannel = Number.isSafeInteger(config.channels?.perChannel) && config.channels.perChannel > 0 ? config.channels.perChannel : 5;
const lanesOpen = () => Math.max(1, Number(channels?.target) || 1);
function runLimit() { return channels ? lanesOpen() * perChannel : politeness.maxConcurrent; }

const transport = createTransport({
  runtimeDir,
  executable: catalog.executable,
  agent: config.agent || 'oc-api',
  log,
  idleMs: Number.isSafeInteger(config.idleTimeoutMs) ? config.idleTimeoutMs : 300000,
  hardMs: Number.isSafeInteger(config.timeoutMs) ? config.timeoutMs : 0,
  toolWaitMs: Number.isSafeInteger(config.toolWaitMs) ? config.toolWaitMs : 600000,
  heartbeatMs: Number.isSafeInteger(config.heartbeatMs) ? config.heartbeatMs : 15000,
  // maxConcurrent limits running turns (the queue below). Conversations that
  // wait for a client tool keep their child, so the child cap is larger and a
  // new agent waits in the queue instead of getting 429 local_capacity.
  maxJobs: Number.isSafeInteger(config.maxChildren) ? config.maxChildren : () => Math.max(64, 3 * runLimit()),
  quietMs: Number.isSafeInteger(config.channels?.quietMs) ? config.channels.quietMs : 120000,
  laneGate: channels ? createLaneGate({ perLane: perChannel, breakerLanes: Number.isSafeInteger(config.channels?.breakerLanes) ? config.channels.breakerLanes : 3, breakerMs: Number.isSafeInteger(config.channels?.breakerMs) ? config.channels.breakerMs : 900000, log }) : null,
  cooldownMs: config.politeness?.cooldownMs ?? 300000,
  cooldownFile: path.join(dataDir, 'cooldown.json'),
  channels,
  channelRetries: Number.isSafeInteger(config.channels?.maxRetries) ? config.channels.maxRetries : 0,
  historyDebug: createHistoryDebug(path.join(dataDir, 'history-debug.log')),
  webSearch: config.webSearch?.enabled !== false,
  searchesPerTurn: Number.isSafeInteger(config.webSearch?.perTurn) && config.webSearch.perTurn > 0 ? config.webSearch.perTurn : 5,
});

/* --------------------------------------------------------- politeness queue */
const politeness = {
  minGapMs: Number.isSafeInteger(config.politeness?.minGapMs) ? config.politeness.minGapMs : 1200,
  maxPerMinute: Number.isSafeInteger(config.politeness?.maxPerMinute) ? config.politeness.maxPerMinute : 30,
  maxConcurrent: Number.isSafeInteger(config.maxConcurrent) ? config.maxConcurrent : 2,
  maxQueue: Number.isSafeInteger(config.maxQueue) ? config.maxQueue : 20,
  maxQueueWaitMs: Number.isSafeInteger(config.maxQueueWaitMs) ? config.maxQueueWaitMs : 120000,
};

const queue = { waiting: [], active: 0, lastStart: 0, starts: [], memoryHold: false };
// Optional free-RAM guard, off by default: os.freemem() on macOS counts only
// unused pages (not reclaimable cache), so it held a Mac at one running turn.
const minFreeMem = (Number.isSafeInteger(config.minFreeMemMB) && config.minFreeMemMB > 0 ? config.minFreeMemMB : 0) * 1048576;

function pump() {
  // With channels on, only the running limit (lanes x perChannel) and the lane
  // gate pace turns: no per-minute cap and a 50 ms start gap, so 20-30 agents run
  // at full speed. Without channels the politeness limits apply.
  const perMinute = channels ? Infinity : politeness.maxPerMinute;
  const minGap = channels ? 50 : politeness.minGapMs;
  while (queue.waiting.length && queue.active < runLimit()) {
    // Each running turn is an OpenCode process (measured ~340 MB per turn on 2026-12-22).
    // Below minFreeMemMB of free RAM no new turn starts until one finishes.
    if (minFreeMem > 0 && queue.active > 0 && os.freemem() < minFreeMem) {
      if (!queue.memoryHold) log(`free memory below ${Math.round(minFreeMem / 1048576)} MB; new turns wait`);
      queue.memoryHold = true;
      setTimeout(pump, 1000).unref();
      return;
    }
    queue.memoryHold = false;
    const now = Date.now();
    queue.starts = queue.starts.filter(at => now - at < 60000);
    if (queue.starts.length >= perMinute) {
      setTimeout(pump, Math.max(100, 60050 - (now - queue.starts[0]))).unref();
      return;
    }
    const gap = queue.lastStart + minGap - now;
    if (gap > 0) { setTimeout(pump, gap + 10).unref(); return; }
    const entry = queue.waiting.shift();
    clearTimeout(entry.timer);
    entry.signal?.removeEventListener?.('abort', entry.abort);
    queue.active++;
    queue.lastStart = Date.now();
    queue.starts.push(queue.lastStart);
    entry.resolve(release);
  }
}

function release() {
  queue.active = Math.max(0, queue.active - 1);
  pump();
}

function acquire(signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(failure(499, 'client_disconnected', 'Client disconnected.'));
    if (queue.waiting.length >= politeness.maxQueue) {
      return reject(failure(429, 'queue_full', 'The adapter queue is full; try again shortly.'));
    }
    const entry = { resolve, reject, signal, timer: null, abort: null };
    const drop = () => {
      const index = queue.waiting.indexOf(entry);
      if (index >= 0) queue.waiting.splice(index, 1);
      clearTimeout(entry.timer);
      signal?.removeEventListener?.('abort', entry.abort);
    };
    entry.abort = () => { drop(); reject(failure(499, 'client_disconnected', 'Client disconnected.')); };
    // maxQueueWaitMs 0 waits as long as the client stays connected.
    if (politeness.maxQueueWaitMs > 0) {
      entry.timer = setTimeout(() => {
        drop();
        reject(failure(429, 'queue_timeout', 'Timed out waiting for a free adapter slot.'));
      }, politeness.maxQueueWaitMs);
      entry.timer.unref?.();
    }
    signal?.addEventListener?.('abort', entry.abort, { once: true });
    queue.waiting.push(entry);
    pump();
  });
}

/* ------------------------------------------------------------------ helpers */
const safeEqual = (a, b) => {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};

function authorized(req) {
  const header = req.headers.authorization || '';
  const supplied = header.startsWith('Bearer ') ? header.slice(7) : req.headers['x-api-key'] || '';
  return safeEqual(supplied, config.apiKey);
}

function allowedHost(req) {
  const host = String(req.headers.host || '').toLowerCase();
  return /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(host) || host === `host.docker.internal:${config.port}`;
}

function allowedOrigin(req) {
  if (!req.headers.origin) return true;
  try {
    const origin = new URL(req.headers.origin);
    return origin.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(origin.hostname) && origin.port === String(config.port);
  } catch { return false; }
}

function reply(res, status, value, headers = {}) {
  if (res.destroyed || res.writableEnded) return;
  const text = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(text);
}

function fail(res, error, requestId) {
  if (res.headersSent || res.destroyed || res.writableEnded) return;
  const headers = {};
  if (requestId) headers['x-request-id'] = requestId;
  const retryAfter = Number(error.retryAfter);
  if (Number.isFinite(retryAfter) && retryAfter > 0) headers['retry-after'] = String(Math.ceil(retryAfter));
  reply(res, error.status || 500, {
    error: { message: error.message || 'Gateway error.', type: error.type || 'gateway_error', code: error.type || 'gateway_error' },
  }, headers);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > (config.maxRequestBytes || 20971520)) { reject(failure(413, 'request_too_large', 'Request body is too large.')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '')));
      } catch {
        reject(failure(400, 'invalid_json', 'Request body must be valid JSON.'));
      }
    });
    req.on('error', reject);
  });
}

/*
 * Prompt policy (see promptPolicy in lib/models.js).
 *
 * OpenCode's free lane refuses a request whose system prompt was replaced and
 * whose built-in tools were all removed; it is an anti-harness gate. So on a
 * free model the adapter keeps OpenCode's own prompt and the `read` tool
 * visible, then appends the client's instructions. Every tool that is not the
 * client's is still denied at execution time and the `read` tool cannot touch
 * the workspace.
 *
 * A model the adapter does not serve through that gate (a paid provider, or a
 * local one) gets the client's prompt verbatim and no built-in tools at all:
 * nothing about this machine reaches the client's request.
 */
const promptPolicyFor = model => promptPolicy(config, model);

function modelPayload(model, cooldowns = {}) {
  const tools = model.tools === true ? 'native' : model.tools === false ? 'unsupported' : 'unverified';
  const payload = {
    id: model.id,
    object: 'model',
    owned_by: model.providerID,
    name: model.name,
    context_window: model.context,
    max_output_tokens: model.output,
    input_modalities: model.vision ? ['text', 'image'] : ['text'],
    supports_images: model.vision === true,
    /*
     * A tools request is always honoured: the adapter registers the client's
     * tools inside OpenCode. Whether a given model actually calls them is the
     * model's business, so `tool_support` says native, unverified or unsupported
     * instead of pretending to know.
     */
    supports_tools: model.tools !== false,
    tool_support: tools,
    api: 'chat_completions',
    provider: model.providerID,
    free: model.free === true,
    paused_ms: cooldowns[model.id] || 0,
    catalog_source: 'opencode models',
  };
  if (model.variant) payload.reasoning_variant = model.variant;
  if (model.variantCap) payload.reasoning_variant_cap = model.variantCap;
  return payload;
}

function snapshot() {
  const current = catalog.current();
  const status = transport.status();
  const blocked = Object.fromEntries(Object.entries(status.cooldowns || {}).filter(([id]) => !(channels && current.models.some(model => model.id === id && model.providerID === 'opencode'))));
  const available = current.models.filter(model => !blocked[model.id]);
  const channelState=channels?{...channels.snapshot(),gate:transport.laneGate?.status(channels.active)||null}:null;
  const channelReady=!config.channels?.enabled||(channelState?.online===true);
  const ready = current.ok && current.models.length > 0 && status.installed && available.length > 0 && channelReady;
  const problem = ready ? null : !channelReady ? {type:'channel_unavailable',message:channelState?.problem||channelStartupError||'Starting Route64 channel'} : !status.installed
    ? { type: 'opencode_missing', message: 'The OpenCode CLI was not found. Install it or set config.executable.' }
    : !current.ok
      ? { type: 'catalog_unavailable', message: `opencode models failed: ${current.reason}` }
      : !current.models.length
        ? { type: 'no_models', message: 'The OpenCode catalogue has no models for this adapter. Check config.providers.' }
        : { type: 'quota', message: `Every model is paused after a rate limit; the first one frees up in about ${describeWait(status.cooldownMs)}.` };
  return {
    ready, problem, catalog: current, transport: status, blocked, available, queue, telemetry, channels:channelState,
    executable: catalog.executable,
    executableVersion: catalog.executableVersion,
    executableSource: catalog.executableSource,
  };
}

/* ---------------------------------------------------------------- HTTP server */
const server = http.createServer(async (req, res) => {
  const external = req.headers['x-request-id'];
  const requestId = typeof external === 'string' && /^[A-Za-z0-9._-]{1,100}$/.test(external) ? external : crypto.randomUUID();
  res.setHeader('x-request-id', requestId);

  let item = null;
  let result = null;
  let ok = false;
  let failureReason = 'request_failed';
  const abort = new AbortController();
  res.on('close', () => { if (!res.writableFinished) abort.abort(); });

  try {
    if (!allowedHost(req)) throw failure(403, 'forbidden_host', 'Host not allowed.');
    if (!allowedOrigin(req)) throw failure(403, 'forbidden_origin', 'Browser origin is not allowed.');
    const url = new URL(req.url, 'http://127.0.0.1');

    if (req.method === 'GET' && url.pathname === '/live') return reply(res, 200, { ok: true });

    if (req.method === 'GET' && url.pathname === '/ready') {
      const state = snapshot();
      const headers = state.transport.cooldownMs > 0 ? { 'retry-after': String(Math.ceil(state.transport.cooldownMs / 1000)) } : {};
      return reply(res, state.ready ? 200 : 503, {
        ready: state.ready,
        models: state.catalog.models.length,
        available: state.available.length,
        active: state.transport.active,
        cooldownMs: state.transport.cooldownMs,
        problem: state.problem,
      }, headers);
    }

    if (!authorized(req)) throw failure(401, 'unauthorized', 'A valid local adapter key is required.');

    if (req.method === 'GET' && url.pathname === '/health') {
      const state = snapshot();
      return reply(res, 200, {
        ok: true,
        ready: state.ready,
        problem: state.problem,
        models: state.catalog.models.length,
        available: state.available.length,
        paused: Object.keys(state.blocked).length,
        catalog: { ok: state.catalog.ok, reason: state.catalog.reason, ageMs: Date.now() - state.catalog.at, discovered: state.catalog.discovered, executable: state.executable, executableVersion: state.executableVersion, executableSource: state.executableSource },
        transport: state.transport,
        channels: state.channels,
        queue: { active: queue.active, waiting: queue.waiting.length, limit: runLimit(), perChannel: channels ? perChannel : null },
        timeouts: { hard_ms: config.timeoutMs ?? 0, idle_ms: config.idleTimeoutMs ?? 300000, heartbeat_ms: config.heartbeatMs ?? 15000, tool_wait_ms: config.toolWaitMs ?? 600000 },
        politeness: { min_gap_ms: politeness.minGapMs, max_per_minute: politeness.maxPerMinute, max_concurrent: runLimit(), per_channel: channels ? perChannel : null, max_queue: politeness.maxQueue },
        usage: telemetry.snapshot(),
        uptimeMs: Date.now() - startedAt,
      });
    }

    if (req.method === 'GET' && url.pathname === '/admin/telemetry') {
      const state = snapshot();
      return reply(res, 200, {
        version: '1.0.0',
        host: config.host,
        port: config.port,
        ready: state.ready,
        problem: state.problem,
        catalogUpdatedAt: state.catalog.at || null,
        catalog: {
          ok: state.catalog.ok,
          reason: state.catalog.reason,
          discovered: state.catalog.discovered,
          executable: state.executable,
          executableVersion: state.executableVersion,
          executableSource: state.executableSource,
        },
        models: state.catalog.models,
        channels: state.channels,
        queue: { active: queue.active, waiting: queue.waiting.length, limit: runLimit(), perChannel: channels ? perChannel : null },
        transport: { active: state.transport.active, waitingForTools: state.transport.waitingForTools, cooldownMs: state.transport.cooldownMs, cooldowns: state.blocked },
        timeouts: { hard_ms: config.timeoutMs ?? 0, idle_ms: config.idleTimeoutMs ?? 300000, heartbeat_ms: config.heartbeatMs ?? 15000 },
        ...telemetry.snapshot(),
      });
    }

    if (req.method === 'POST' && url.pathname === '/admin/reset-tps') {
      try { telemetry.resetSpeeds(); } catch (error) { throw failure(503, 'tps_reset_failed', error.message); }
      return reply(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/admin/clear-cooldown') {
      const model = url.searchParams.get('model') || undefined;
      const cooldowns = transport.clearCooldown(model);
      return reply(res, 200, { ok: true, cleared: model || 'all', cooldowns });
    }

    // Retire one open lane for 60 s (?channel=<index>, default the first open lane); the next free lane replaces it.
    if (req.method === 'POST' && url.pathname === '/admin/rotate') {
      if (!channels || !channels.active.length) throw failure(503, 'channel_unavailable', 'No active channel to rotate.');
      const asked = url.searchParams.get('channel');
      const previous = asked === null ? channels.active[0] : Number(asked);
      if (!channels.active.includes(previous)) throw failure(400, 'invalid_channel', 'That channel is not open.');
      channels.markLimited(previous, 60, 'manual_rotation', true);
      transport.laneGate?.limited(previous, { manual: true });
      return reply(res, 200, { ok: true, previous, active: channels.active.slice() });
    }

    // Number of lanes open at once (1..50), saved in data/settings.json.
    if (req.method === 'POST' && url.pathname === '/admin/channels/active') {
      if (!channels) throw failure(503, 'channel_unavailable', 'Route64 channels are not enabled.');
      const body = await readJson(req);
      const wanted = Number(body?.active);
      if (!Number.isSafeInteger(wanted) || wanted < 1) throw failure(400, 'invalid_request', 'active must be a whole number from 1.');
      const active = channels.setTarget(wanted);
      saveSettings({ activeChannels: active });
      log(`active channels set to ${active}; up to ${runLimit()} turns run at once`);
      pump();
      return reply(res, 200, { ok: true, active, open: channels.active.slice(), maxActive: channels.maxActive, running: runLimit(), perChannel });
    }

    if (req.method === 'POST' && url.pathname === '/admin/lane-reset') {
      transport.laneGate?.reset();
      return reply(res, 200, { ok: true, gate: transport.laneGate?.status() || null });
    }

    if (req.method === 'POST' && url.pathname === '/admin/shutdown') {
      reply(res, 200, { ok: true });
      shutdown();
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/models') {
      const current = catalog.current();
      if (!current.ok) throw failure(503, 'catalog_unavailable', `The OpenCode catalogue is unavailable: ${current.reason}`);
      const cooldowns = snapshot().blocked;
      return reply(res, 200, { object: 'list', data: current.models.map(model => modelPayload(model, cooldowns)) });
    }

    if (req.method === 'GET' && /^\/v1\/models\/[^/]+$/.test(url.pathname)) {
      const id = decodeURIComponent(url.pathname.slice('/v1/models/'.length));
      const current = catalog.current();
      if (!current.ok) throw failure(503, 'catalog_unavailable', `The OpenCode catalogue is unavailable: ${current.reason}`);
      const model = current.models.find(entry => entry.id === id);
      if (!model) throw failure(404, 'model_unavailable', 'Model is not in the current free catalogue.');
      return reply(res, 200, modelPayload(model, snapshot().blocked));
    }

    if (req.method === 'POST' && url.pathname === '/v1/responses') {
      throw failure(501, 'unsupported_endpoint', 'This adapter serves Chat Completions only. Use POST /v1/chat/completions.');
    }

    if (req.method !== 'POST' || url.pathname !== '/v1/chat/completions') {
      throw failure(404, 'not_found', 'Endpoint not found.');
    }

    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) {
      throw failure(415, 'content_type', 'Content-Type must be application/json.');
    }

    const body = await readJson(req);
    if (!body || typeof body.model !== 'string') throw failure(400, 'invalid_request', 'A model id is required.');
    const current = catalog.current();
    if (!current.ok) throw failure(503, 'catalog_unavailable', `The OpenCode catalogue is unavailable: ${current.reason}`);
    const model = current.models.find(entry => entry.id === body.model);
    if (!model) throw failure(400, 'model_unavailable', 'Model is not in the current free catalogue. Call GET /v1/models.');
    if (containsImages(body.messages) && !model.vision) throw failure(400, 'unsupported_input', 'Image input is not declared for this model. Select a vision-capable model.');
    if(config.channels?.enabled && !channels && model.providerID==='opencode')throw failure(503,'channel_unavailable','Route64 channel manager is unavailable; direct routing is disabled.');

    item = telemetry.begin(requestId, body.model, body.stream === true);
    const slot = await acquire(abort.signal);
    item.phase = 'connecting';
    const startedAtMs = performance.now();
    /*
     * TTFT: time from the request to the first byte this adapter writes to the
     * client. A streamed turn writes its first SSE frame as soon as the child
     * says something, so the number is real. A non-streaming turn writes once,
     * at the end, so it is reported as null rather than as a misleading TTFT.
     */
    let ttftMs = null;
    if (body.stream === true) {
      const observer = new StreamUsageObserver();
      const write = res.write.bind(res);
      res.write = (chunk, ...rest) => {
        if (ttftMs === null) ttftMs = performance.now() - startedAtMs;
        observer.push(chunk);
        if (observer.outputEvents && item) item.phase = 'streaming';
        return write(chunk, ...rest);
      };
    }
    let usage = null;
    try {
      const requestedVariant = model.variant || body.variant || body.reasoning_effort || null;
      const effectiveVariant = capVariant(model, requestedVariant);
      if (effectiveVariant !== requestedVariant) log(`variant ${requestedVariant} capped to ${effectiveVariant} for ${model.id} (output ${model.output})`);
      result = await transport.complete({
        ...body,
        providerID: model.providerID,
        modelID: model.modelID,
        modelVision: model.vision === true,
        variant: effectiveVariant,
        systemMode: promptPolicyFor(model).systemMode,
        keepNative: promptPolicyFor(model).keepNative,
      }, res, requestId);
    } finally {
      slot();
    }
    ok = result.ok;
    usage = result.usage;
    item.phase = ok ? 'complete' : 'failed';
    const elapsed = performance.now() - startedAtMs;
    telemetry.finish(item, ok, result.status, usage, ok ? null : result.errorType,
      usage ? usage.completion * 1000 / Math.max(1, elapsed) : null,
      { ttftMs, finish: result.finishReason || null });
    item = null;
  } catch (error) {
    failureReason = error.type || 'gateway_error';
    fail(res, error, requestId);
    if (item) {
      telemetry.finish(item, false, error.status || 502, null, failureReason, null);
      item = null;
    }
  }
});

server.on('clientError', (error, socket) => {
  // A peer can reset its TCP connection after the HTTP parser rejects it.
  // Without a listener, a later socket error can terminate the whole gateway.
  socket.on('error', () => socket.destroy());
  if (!socket.writable) return socket.destroy();
  socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
});
server.timeout = 0;
server.requestTimeout = 0;
server.headersTimeout = 60000;

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  log('shutdown requested');
  try { transport.close(); } catch {}
  if(channels)void channels.close();
  server.close(() => { process.exitCode = 0; });
  server.closeAllConnections?.();
  setTimeout(() => { process.exitCode = 0; }, 4000).unref();
}

if (require.main === module) {
  server.listen(config.port, config.host, () => {
    log(`OpenCode Adapter listening on http://${config.host}:${config.port}/v1`);
    console.log(`OpenCode Adapter: http://${config.host}:${config.port}/v1  (key: ${config.apiKey})`);
    catalog.refresh().catch(() => {});
    const timer = setInterval(() => catalog.refresh().catch(() => {}), catalog.ttl);
    timer.unref();
    try { fs.writeFileSync(stateFile, JSON.stringify({ pid: process.pid, port: config.port, startedAt: Date.now() }), { mode: 0o600 }); } catch {}
  });

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => { shutdown(); });
  }
}

module.exports = { server, shutdown, transport, catalog };
