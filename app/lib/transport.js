'use strict';
/*
 * Transport: one OpenCode `run` child process per conversation.
 *
 * The child runs with `--standalone`, so it gets its own private OpenCode
 * server instead of touching the user's running app. The client's tools are
 * registered inside that child by the bridge plugin, which calls back to the
 * loopback IPC server here and blocks until the API client returns a result.
 *
 * Nothing is executed by OpenCode: every tool call is the client's. Text and
 * reasoning arrive as real deltas from the plugin's event subscription, so the
 * HTTP response is a genuine SSE stream rather than a single buffered chunk.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { spawn } = require('node:child_process');

const ROLES = new Set(['system', 'developer', 'user', 'assistant', 'tool']);
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const MODEL_ID = /^[A-Za-z0-9_.:/-]{1,160}$/;
const VARIANTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const TOOL_PUBLISH_DELAY_MS = 120;

const { createLaneGate } = require('./lane-gate');
const websearch = require('./websearch');
const failure = (status, type, message, extra) => Object.assign(new Error(message), { status, type }, extra);
const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);

/*
 * A quota pause is kept per model, because OpenCode's free limits are per
 * model: in one minute one free model answered while another was refused. A
 * pause must survive a restart too — hammering a limit after a crash is exactly
 * the behaviour that gets a machine blocked.
 */
function loadCooldowns(file) {
  if (!file) return {};
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    const source = saved && typeof saved.models === 'object' && saved.models ? saved.models : {};
    const now = Date.now();
    const out = {};
    for (const [id, value] of Object.entries(source)) {
      const until = Number(value);
      if (typeof id === 'string' && Number.isFinite(until) && until > now) out[id] = until;
    }
    return out;
  } catch { return {}; }
}

function saveCooldowns(file, cooldowns) {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ models: cooldowns }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch { /* an unsaved pause is not worth failing a response over */ }
}

/*
 * Tool wire names are opaque on purpose. OpenCode's free tier refuses
 * agent-shaped requests whose tool declarations carry another client's
 * vocabulary: a tiny fresh request declaring both `CreateWorkflow` and
 * `GetWorkflowRun` was refused with FreeUsageLimitError even though a small
 * probe passed on the same channel. Keeping the client name inside the wire
 * name defeated the bridge's renaming. The hash keeps the mapping
 * deterministic for tool-call history while the description (which still
 * starts with the client tool's name) tells the model what the tool does.
 */
const wireName = name => 'client_' + crypto.createHash('sha256').update(String(name)).digest('hex').slice(0, 16);

const TITLE_SYSTEM_MARKER = 'You name conversations so the user can find them later in a list of past sessions.';
const TITLE_USER_MARKER = 'Reply with only the title.';
const TITLE_MESSAGE_MARKER = '<message>\n';

function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(part => (typeof part?.text === 'string' ? part.text : '')).join('\n');
  return '';
}

function titleSubject(text) {
  const match = TITLE_MESSAGE_MARKER && text.split(TITLE_MESSAGE_MARKER)[1]?.split('\n</message>')[0];
  return typeof match === 'string' && match.trim() ? match.trim() : text.trim();
}

function localSessionTitle(messages) {
  if (!Array.isArray(messages) || messages.length !== 2) return null;
  const [system, user] = messages;
  if (system?.role !== 'system' || user?.role !== 'user') return null;
  const systemText = contentText(system.content);
  const userText = contentText(user.content);
  if (!systemText.includes(TITLE_SYSTEM_MARKER) || !userText.includes(TITLE_USER_MARKER)) return null;
  if (!userText.includes(TITLE_MESSAGE_MARKER)) return null;
  const subject = titleSubject(userText).replace(/\s+/g, ' ').trim();
  if (!subject) return 'New session';
  const words = subject.split(/\s+/u).filter(Boolean).slice(0, 5);
  let title = words.join(' ').replace(/[.\s]+$/u, '');
  // Keep the casing of the user's own words; only ask for a usable short title.
  title = title.charAt(0).toUpperCase() + title.slice(1);
  return title ? title.slice(0, 80) : 'New session';
}

function describeWait(ms) {
  const minutes = Math.round(ms / 60000);
  if (minutes < 1) return `${Math.max(1, Math.round(ms / 1000))}s`;
  if (minutes < 90) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.round(minutes / 60);
  return `${hours} hour${hours === 1 ? '' : 's'}`;
}

/* ------------------------------------------------------------- validation */

function validateContent(content, where) {
  if (content === undefined || content === null) return;
  if (typeof content === 'string') return;
  if (!Array.isArray(content)) throw failure(400, 'unsupported_input', `Unsupported content in a ${where} message.`);
  for (const part of content) {
    if (part?.type === 'text' && typeof part.text === 'string') continue;
    if ((where === 'user' || where === 'tool') && part?.type === 'image_url') {
      const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
      if (typeof url !== 'string') throw failure(400, 'unsupported_input', 'An image_url must contain an image URL.');
      const data = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/i.exec(url);
      if (data && data[2].length % 4 === 0 && Buffer.from(data[2], 'base64').length > 0) continue;
      try {
        const parsed = new URL(url);
        if (where === 'user' && parsed.protocol === 'https:' && /\.(?:png|jpe?g|webp|gif)$/i.test(parsed.pathname)) continue;
      } catch {}
      throw failure(400, 'unsupported_input', 'Images must be PNG, JPEG, WebP or GIF base64 data URLs; user HTTPS image URLs must include a supported file extension.');
    }
    throw failure(400, 'unsupported_input', `Unsupported content in a ${where} message.`);
  }
}

function containsImages(messages) {
  return Array.isArray(messages) && messages.some(message => Array.isArray(message?.content) && message.content.some(part => part?.type === 'image_url'));
}

function validate(body) {
  if (!isObject(body)) throw failure(400, 'invalid_request', 'The request body must be a JSON object.');
  if (typeof body.model !== 'string' || !MODEL_ID.test(body.model)) throw failure(400, 'invalid_request', 'A model id is required.');
  if (!Array.isArray(body.messages) || !body.messages.length) throw failure(400, 'invalid_request', 'messages must be a non-empty array.');
  if (body.n !== undefined && body.n !== 1) throw failure(400, 'unsupported_parameter', 'Only one completion is supported.');
  if (body.stream !== undefined && typeof body.stream !== 'boolean') throw failure(400, 'invalid_request', 'stream must be a boolean.');
  if (body.response_format !== undefined && body.response_format?.type !== 'text') {
    throw failure(400, 'unsupported_parameter', 'Structured response_format is not supported by the OpenCode transport.');
  }
  if (body.tool_choice !== undefined && !['auto', 'none'].includes(body.tool_choice)) {
    throw failure(400, 'unsupported_parameter', 'Only tool_choice "auto" and "none" are supported; the client owns tool execution.');
  }
  if (body.reasoning_effort !== undefined && !VARIANTS.has(body.reasoning_effort)) {
    throw failure(400, 'unsupported_parameter', 'Unsupported reasoning_effort.');
  }
  if (!Array.isArray(body.messages)) throw failure(400, 'invalid_request', 'messages must be an array.');

  const tools = [];
  const aliases = new Map();
  if (body.tools !== undefined && !Array.isArray(body.tools)) throw failure(400, 'invalid_request', 'tools must be an array.');
  for (const tool of body.tools || []) {
    const fn = tool?.function;
    if (tool?.type !== 'function' || !fn || typeof fn.name !== 'string' || !TOOL_NAME.test(fn.name)
      || !isObject(fn.parameters)) {
      throw failure(400, 'unsupported_tool', 'Each tool must be a named function with an object JSON schema.');
    }
    if (aliases.has(fn.name)) throw failure(400, 'invalid_request', `Duplicate tool name: ${fn.name}`);
    const wire = wireName(fn.name);
    aliases.set(fn.name, wire);
    const description = typeof fn.description === 'string' ? fn.description.slice(0, 10000) : '';
    tools.push({
      clientName: fn.name,
      wireName: wire,
      description: `${fn.name}: ${description}`.slice(0, 10000),
      parameters: fn.parameters,
    });
  }

  const system = [];
  const messages = [];
  for (const message of body.messages) {
    if (!isObject(message) || !ROLES.has(message.role)) throw failure(400, 'unsupported_message', 'Unsupported message role.');
    validateContent(message.content, message.role);
    if (message.role === 'system' || message.role === 'developer') {
      const text = typeof message.content === 'string'
        ? message.content
        : (message.content || []).map(part => part.text).join('\n');
      if (text.trim()) system.push(text);
      continue;
    }
    if (message.role === 'assistant' && message.tool_calls !== undefined) {
      if (!Array.isArray(message.tool_calls)) throw failure(400, 'invalid_request', 'Invalid tool call history.');
      for (const call of message.tool_calls) {
        const name = call?.function?.name;
        if (call?.type !== 'function' || typeof call.id !== 'string' || !call.id
          || typeof name !== 'string' || !TOOL_NAME.test(name)
          || typeof call.function.arguments !== 'string') {
          throw failure(400, 'unsupported_tool', 'Unsupported tool call history.');
        }
        try { JSON.parse(call.function.arguments || '{}'); } catch { throw failure(400, 'invalid_request', 'Tool call arguments must be JSON.'); }
        if (!aliases.has(name)) aliases.set(name, wireName(name));
      }
    }
    if (message.role === 'tool' && typeof message.tool_call_id !== 'string') {
      throw failure(400, 'invalid_request', 'A tool result needs tool_call_id.');
    }
    messages.push(message);
  }

  const knownCalls = new Set();
  const answered = new Set();
  for (const message of messages) {
    if (message.role === 'assistant') for (const call of message.tool_calls || []) knownCalls.add(call.id);
    if (message.role === 'tool') {
      if (!knownCalls.has(message.tool_call_id)) {
        throw failure(400, 'invalid_request', 'A tool result has no matching prior tool call in this conversation.');
      }
      if (answered.has(message.tool_call_id)) {
        throw failure(400, 'invalid_request', 'Duplicate tool results for the same tool call in this conversation.');
      }
      answered.add(message.tool_call_id);
    }
  }
  for (const id of knownCalls) {
    if (!answered.has(id)) {
      throw failure(400, 'missing_tool_result', 'Every assistant tool call needs a result message before the conversation continues.');
    }
  }

  const options = {};
  for (const [field, target] of [['temperature', 'temperature'], ['top_p', 'topP'], ['frequency_penalty', 'frequencyPenalty'],
    ['presence_penalty', 'presencePenalty'], ['seed', 'seed']]) {
    if (body[field] === undefined) continue;
    if (typeof body[field] !== 'number' || !Number.isFinite(body[field])) throw failure(400, 'invalid_request', `Invalid ${field}.`);
    options[target] = body[field];
  }
  const maxTokens = body.max_completion_tokens ?? body.max_tokens;
  if (maxTokens !== undefined) {
    if (!Number.isSafeInteger(maxTokens) || maxTokens < 1) throw failure(400, 'invalid_request', 'Invalid maximum output tokens.');
    // Some upstream providers reject max_output_tokens below 16. Clients that
    // ask for a tiny cap (probes, cheap tests) would otherwise get an opaque
    // 502. Clamp to the provider minimum; the reply is still truncated to
    // the client's cap where the client enforces it.
    options.maxTokens = Math.max(16, maxTokens);
  }

  if (body.tool_choice === 'none') tools.length = 0;

  return {
    model: body.model,
    providerID: typeof body.providerID === 'string' ? body.providerID : null,
    modelID: typeof body.modelID === 'string' ? body.modelID : null,
    modelVision: body.modelVision === true,
    variant: body.variant ?? (body.reasoning_effort && body.reasoning_effort !== 'none' ? body.reasoning_effort : null),
    systemMode: body.systemMode === 'append' ? 'append' : 'replace',
    keepNative: body.keepNative === true,
    stream: body.stream === true,
    includeUsage: body.stream_options?.include_usage === true,
    system: system.length ? system : ['You are a helpful assistant.'],
    messages,
    tools,
    aliases: [...aliases].map(([clientName, wire]) => ({ clientName, wireName: wire })),
    options,
  };
}

/* ------------------------------------------------------------- IPC helpers */

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) { reject(failure(413, 'request_too_large', 'Bridge payload is too large.')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function openAiUsage(tokens) {
  if (!tokens || !isObject(tokens)) return null;
  const prompt = Number.isSafeInteger(tokens.prompt) ? tokens.prompt : null;
  const completion = Number.isSafeInteger(tokens.completion) ? tokens.completion : null;
  if (prompt === null && completion === null) return null;
  const total = prompt !== null && completion !== null ? prompt + completion : null;
  return {
    prompt,
    completion,
    total,
    reasoning: Number.isSafeInteger(tokens.reasoning) ? tokens.reasoning : null,
    cached: Number.isSafeInteger(tokens.cached) ? tokens.cached : null,
  };
}

/* The OpenAI wire shape. A value the provider did not report stays absent. */
function usagePayload(usage) {
  const payload = {};
  if (usage.prompt !== null) payload.prompt_tokens = usage.prompt;
  if (usage.completion !== null) payload.completion_tokens = usage.completion;
  if (usage.total !== null) payload.total_tokens = usage.total;
  if (usage.reasoning !== null) payload.completion_tokens_details = { reasoning_tokens: usage.reasoning };
  if (usage.cached !== null) payload.prompt_tokens_details = { cached_tokens: usage.cached };
  return payload;
}

/* --------------------------------------------------------------- transport */

function createTransport(options) {
  const {
    runtimeDir,
    executable,
    agent = 'oc-api',
    log = () => {},
    idleMs = 300000,
    hardMs = 0,
    toolWaitMs = 600000,
    heartbeatMs = 15000,
    maxJobs = 2,
    cooldownMs = 300000,
    cooldownFile = null,
    spawnImpl = spawn,
    channels = null,
    channelRetries = 0,
    quotaProbe = null,
    historyDebug = null,
    // Gateway-side web search (lib/websearch.js): offered to every model as the
    // tool `gateway_web_search` and run here, so it works for any client.
    webSearch = false,
    searchImpl = websearch.search,
    // Searches allowed per client turn; without a cap a model can search in a loop and never answer.
    searchesPerTurn = 5,
    laneGate = null,
    quietMs = 120000,
  } = options;

  const jobs = new Map();
  const calls = new Map();
  // Route64 lanes: a lane that has not served yet admits one canary turn first
  // (lib/lane-gate.js). The channel manager asks the gate when it picks a lane.
  const gate = channels ? (laneGate || createLaneGate({ log })) : null;
  if (gate) channels.gate = gate;
  /*
   * A lane switch is safe only when no model request is still streaming: jobs
   * waiting for a tool result are idle, and a job that just released its lease
   * (the one that discovered the limit) is already going to be respawned.
   * The stable router then closes the old keep-alive sockets and the next
   * request goes out on the new /64, so other conversations resume without
   * being replayed.
   */
  function waitForQuiet(timeoutMs = quietMs) {
    const deadline = Date.now() + timeoutMs;
    return new Promise(resolve => {
      const check = () => {
        const active = [...jobs.values()].some(job => !job.closed && job.channelLease && job.request && !job.waiting && !job.error);
        if (!active || Date.now() >= deadline) return resolve();
        setTimeout(check, 250).unref?.();
      };
      check();
    });
  }
  if (channels) channels.waitForQuiet = waitForQuiet;
  let cooldowns = loadCooldowns(cooldownFile);
  let port = 0;
  let closed = false;

  const ipc = http.createServer((req, res) => {
    const token = String(req.headers.authorization || '').replace(/^Bearer /, '');
    const job = jobs.get(token);
    if (!job || job.closed) { res.writeHead(403, { 'content-type': 'application/json' }); res.end('{"error":"unknown job"}'); return; }
    if (req.method === 'GET' && req.url === '/config') {
      /*
       * `job.request` is deliberately null while a published tool call waits
       * for the client (and after the turn settles). OpenCode asks /config for
       * every model request, so a request that arrives in that window used to
       * throw "Cannot read properties of null (reading 'tools')" and take the
       * whole adapter down with it. The tool list, prompt and options belong to
       * the conversation, so the last request is the right answer there; the
       * client's next continuation replaces it in complete().
       */
      const request = job.request || job.lastRequest;
      job.configReady = true;
      const body = JSON.stringify({
        tools: request.tools,
        aliases: request.aliases,
        messages: request.messages,
        system: request.system,
        systemMode: job.systemMode,
        /*
         * keepNative must travel with the config: without it the plugin saw
         * `undefined` and deleted every OpenCode tool, which turned a gated
         * free model's request into a tool-less one instead of agent-shaped
         * traffic. The server decides this per model, so the child has to hear
         * the same decision.
         */
        keepNative: job.keepNative === true,
        webSearch: webSearch === true,
        // false once this turn used its search budget: the plugin then drops the tool
        webSearchOpen: webSearch === true && (job.searches || 0) < searchesPerTurn,
        options: request.options,
      });
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(body);
      return;
    }
    if (req.method === 'POST' && req.url === '/tool') {
      readBody(req, 4 * 1024 * 1024).then(raw => {
        let value;
        try { value = JSON.parse(raw); } catch { res.writeHead(400); res.end(); return; }
        if (!isObject(value) || typeof value.id !== 'string' || value.id.length > 256
          || typeof value.wire !== 'string' || !job.toolNames.has(value.wire) || calls.has(value.id)) {
          res.writeHead(400); res.end(); return;
        }
        job.pending.set(value.id, { id: value.id, name: job.clientByWire.get(value.wire), input: value.input, reply: res, announced: false });
        calls.set(value.id, job);
        touch(job, toolWaitMs);
        clearTimeout(job.publishTimer);
        job.publishTimer = setTimeout(() => publish(job), TOOL_PUBLISH_DELAY_MS);
        job.publishTimer.unref?.();
      }).catch(() => { if (!res.headersSent) res.writeHead(400); res.end(); });
      return;
    }
    if (req.method === 'POST' && req.url === '/search') {
      if (!webSearch) { res.writeHead(404); res.end(); return; }
      readBody(req, 64 * 1024).then(async raw => {
        let value;
        try { value = JSON.parse(raw); } catch { res.writeHead(400); res.end(); return; }
        const query = typeof value?.query === 'string' ? value.query.trim().slice(0, 400) : '';
        if (query.length < 2) { res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }); res.end('A search query of at least two characters is required.'); return; }
        const list = v => (Array.isArray(v) ? v.filter(x => typeof x === 'string' && x).slice(0, 20) : undefined);
        job.searches = (job.searches || 0) + 1;
        if (job.searches > searchesPerTurn) {
          res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
          res.end(`The web search limit for this turn (${searchesPerTurn}) is reached. Do not search again; answer now from the results you already have, and say what you could not confirm.`);
          return;
        }
        touch(job, idleMs);
        const started = Date.now();
        try {
          const results = await searchImpl(query, { allowedDomains: list(value.allowed_domains), blockedDomains: list(value.blocked_domains) });
          log(`web search: ${results.length} results in ${Date.now() - started}ms`);
          if (!job.closed) touch(job, idleMs);
          res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
          res.end(websearch.formatResults(query, results));
        } catch (error) {
          log(`web search failed: ${String(error?.message || error).slice(0, 160)}`);
          res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('Web search is unavailable right now: ' + String(error?.message || 'unknown error').slice(0, 160));
        }
      }).catch(() => { if (!res.headersSent) res.writeHead(400); res.end(); });
      return;
    }
    if (req.method === 'POST' && req.url === '/event') {
      readBody(req, 64 * 1024).then(raw => {
        let value;
        try { value = JSON.parse(raw); } catch { res.writeHead(400); res.end(); return; }
        onEvent(job, value);
        res.writeHead(204); res.end();
      }).catch(() => { if (!res.headersSent) res.writeHead(400); res.end(); });
      return;
    }
    res.writeHead(404); res.end();
  });

  ipc.on('clientError', (_error, socket) => {
    socket.on('error', () => socket.destroy());
    socket.destroy();
  });

  const ready = new Promise((resolve, reject) => {
    ipc.once('error', reject);
    ipc.listen(0, '127.0.0.1', () => { port = ipc.address().port; ipc.unref(); resolve(); });
  });

  /* ------------------------------------------------------------ job output */

  function chunk(job, request, delta, finish = null, usage = null) {
    const res = request && request.res;
    if (!res || res.destroyed) return;
    if(res.writableLength>1024*1024){failJob(job,failure(502,'stream_buffer_overflow','The client is too slow to receive the stream.'));return;}
    const payload = {
      id: job.completionId,
      object: 'chat.completion.chunk',
      created: job.created,
      model: job.model,
      choices: usage && !delta && finish === null ? [] : [{ index: 0, delta, finish_reason: finish }],
    };
    if (usage) payload.usage = usage;
    res.write('data: ' + JSON.stringify(payload) + '\n\n');
  }

  function ensureStream(job, request = job.request) {
    if (job.streaming) return true;
    if (!request || request.res.destroyed) return false;
    request.res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    job.streaming = true;
    job.heartbeat = setInterval(() => {
      if (job.request && !job.request.res.destroyed) job.request.res.write(': keep-alive\n\n');
    }, heartbeatMs);
    job.heartbeat.unref?.();
    chunk(job, request, { role: 'assistant' });
    return true;
  }

  function stopHeartbeat(job) {
    if (job.heartbeat) clearInterval(job.heartbeat);
    job.heartbeat = null;
  }

  /*
   * A lane is blamed for a refusal only when another lane then serves the same
   * turn. A turn refused on both is at fault itself and marks neither.
   */
  function served(job) {
    gate?.output(job);
    const suspect = job.suspectLane;
    if (suspect == null || job.channelId === suspect) return;
    job.suspectLane = null;
    job.refusedLanes = null;
    channels.markLimited(suspect, 3600, 'refused_served_elsewhere', true);
    gate?.limited(suspect);
  }

  function emit(job, kind, text) {
    if (typeof text !== 'string' || !text) return;
    if (kind === 'text') job.text += text; else job.reasoning += text;
    if(job.text.length+job.reasoning.length>4*1024*1024){failJob(job,failure(502,'stream_buffer_overflow','The model output exceeded the bounded buffer.'));return;}
    if (kind === 'text') job.deltas++;
    served(job);
    if (!job.request || !job.request.stream) return;
    if (!ensureStream(job)) return;
    chunk(job, job.request, kind === 'text' ? { content: text } : { reasoning_content: text });
  }

  function respondError(res, error, requestId) {
    if (res.destroyed || res.writableEnded) return;
    const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
    if (requestId) headers['x-request-id'] = requestId;
    const retryAfter = Number(error.retryAfter);
    if (Number.isFinite(retryAfter) && retryAfter > 0) headers['retry-after'] = String(Math.ceil(retryAfter));
    const body = { error: { message: error.message || 'Gateway error.', type: error.type || 'gateway_error', code: error.type || 'gateway_error' } };
    res.writeHead(error.status || 502, headers);
    res.end(JSON.stringify(body));
  }

  /* --------------------------------------------------------- final output */

  function settle(job, result) {
    const request = job.request;
    if (!request) return;
    stopHeartbeat(job);
    clearTimeout(job.idle);
    job.idle = null;
    const res = request.res;
    if (result.error) {
      if(job.channelId != null) channels?.recordUsage?.(job.channelId, null);
      job.request = null;
      if (job.streaming && !res.destroyed) {
        res.write('data: ' + JSON.stringify({ error: { message: result.error.message, type: result.error.type, code: result.error.type } }) + '\n\n');
        res.end('data: [DONE]\n\n');
      } else {
        respondError(res, result.error, job.requestId);
      }
      request.resolve({ status: result.error.status || 502, ok: false, usage: result.usage || null, errorType: result.error.type });
      return;
    }
    served(job);
    const usage = openAiUsage(result.usage);
    if(job.channelId != null) channels?.recordUsage?.(job.channelId, usage?.total ?? null);
    if (request.stream) {
      ensureStream(job, request);
      const text = result.text || '';
      // Some CLI versions report reasoning only in their final JSON output,
      // without plugin deltas. Preserve it once rather than silently dropping it.
      if (!job.reasoning && result.reasoning) chunk(job, request, { reasoning_content: result.reasoning });
      if (!job.deltas && text) chunk(job, request, { content: text });
      else if (job.deltas && text && !job.text) chunk(job, request, { content: text });
      chunk(job, request, {}, result.finishReason || 'stop');
      if (request.includeUsage && usage) chunk(job, request, null, null, usagePayload(usage));
      res.end('data: [DONE]\n\n');
    } else {
      const message = { role: 'assistant', content: result.text || null };
      if (result.reasoning) message.reasoning_content = result.reasoning;
      const body = {
        id: job.completionId,
        object: 'chat.completion',
        created: job.created,
        model: job.model,
        choices: [{ index: 0, message, finish_reason: result.finishReason || 'stop' }],
        usage: usage ? usagePayload(usage) : null,
      };
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    }
    job.request = null;
    request.resolve({ status: 200, ok: true, usage, finishReason: result.finishReason || 'stop' });
  }

  function publish(job) {
    job.publishTimer = null;
    if (job.closed || !job.request) return;
    const fresh = [...job.pending.values()].filter(call => !call.announced);
    if (!fresh.length) return;
    served(job);
    for (const call of fresh) call.announced = true;
    const callsOut = fresh.map(call => ({ id: call.id, name: call.name, arguments: JSON.stringify(call.input ?? {}) }));
    const request = job.request;
    const usage = openAiUsage(job.tokens);
    if(job.channelId != null) channels?.recordUsage?.(job.channelId, usage?.total ?? null);
    const text = job.text || job.parts;

    job.request = null;
    stopHeartbeat(job);
    clearTimeout(job.idle);
    job.idle = null;

    if (request.stream) {
      job.streaming = true;
      const res = request.res;
      if (!res.headersSent) {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        request.res.write('data: ' + JSON.stringify({
          id: job.completionId, object: 'chat.completion.chunk', created: job.created, model: job.model,
          choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
        }) + '\n\n');
      }
      if (!job.deltas && text) res.write('data: ' + JSON.stringify({
        id: job.completionId, object: 'chat.completion.chunk', created: job.created, model: job.model,
        choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
      }) + '\n\n');
      res.write('data: ' + JSON.stringify({
        id: job.completionId, object: 'chat.completion.chunk', created: job.created, model: job.model,
        choices: [{
          index: 0,
          delta: { tool_calls: callsOut.map((call, index) => ({ index, id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } })) },
          finish_reason: null,
        }],
      }) + '\n\n');
      res.write('data: ' + JSON.stringify({
        id: job.completionId, object: 'chat.completion.chunk', created: job.created, model: job.model,
        choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      }) + '\n\n');
      if (request.includeUsage && usage) res.write('data: ' + JSON.stringify({
        id: job.completionId, object: 'chat.completion.chunk', created: job.created, model: job.model,
        choices: [], usage: usagePayload(usage),
      }) + '\n\n');
      res.end('data: [DONE]\n\n');
    } else {
      const message = {
        role: 'assistant',
        content: text || null,
        tool_calls: callsOut.map(call => ({ id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } })),
      };
      request.res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      request.res.end(JSON.stringify({
        id: job.completionId, object: 'chat.completion', created: job.created, model: job.model,
        choices: [{ index: 0, message, finish_reason: 'tool_calls' }],
        usage: usage ? usagePayload(usage) : null,
      }));
    }
    job.streaming = false;
    job.text = '';
    job.reasoning = '';
    job.parts = '';
    job.partReasoning = '';
    job.deltas = 0;
    job.tokens = null;
    job.waiting = true;
    job.everPublishedTool = true;
    job.networkRetries = 0;
    request.resolve({ status: 200, ok: true, usage, finishReason: 'tool_calls' });
    touch(job, toolWaitMs);
  }

  function touch(job, ms) {
    clearTimeout(job.idle);
    job.idle = setTimeout(() => {
      if (job.closed) return;
      const waitingForTool = [...job.pending.values()].some(call => call.announced);
      const message = waitingForTool
        ? 'The client did not return the tool result in time.'
        : `No model progress for ${Math.round(ms / 1000)}s; the turn was interrupted.`;
      failJob(job, failure(504, waitingForTool ? 'tool_result_timeout' : 'upstream_timeout', message));
    }, ms);
    job.idle.unref?.();
  }

  function failJob(job, error) {
    if (job.closed) return;
    job.error = error;
    try { job.child?.kill(); } catch {}
    cleanup(job);
    settle(job, { error });
  }

  function cleanup(job) {
    if (job.closed) return;
    job.closed = true;
    gate?.done(job);
    clearTimeout(job.idle);
    clearTimeout(job.publishTimer);
    stopHeartbeat(job);
    jobs.delete(job.token);
    if(job.probeChild){try{job.probeChild.kill()}catch{}job.probeChild=null;}
    if(job.channelLease){job.channelLease.release();job.channelLease=null;}
    for (const [id, call] of job.pending) {
      calls.delete(id);
      if (!call.reply.writableEnded) { try { call.reply.writeHead(410); call.reply.end(); } catch {} }
    }
    job.pending.clear();
  }

  function onEvent(job, event) {
    if (job.closed || !isObject(event)) return;
    if (process.env.OC_ADAPTER_DEBUG === '1') log(`relay ${event.type}`);
    touch(job, job.waiting ? toolWaitMs : idleMs);
    const data = isObject(event.data) ? event.data : {};
    switch (event.type) {
      case 'session.text.delta':
        emit(job, 'text', typeof data.delta === 'string' ? data.delta : '');
        break;
      case 'session.reasoning.delta':
        emit(job, 'reasoning', typeof data.delta === 'string' ? data.delta : '');
        break;
      case 'session.step.ended': {
        // Tokens are merged once, from the CLI's own --format json step_finish
        // line in handleStdout(). The plugin relays the same step completion
        // here too; merging tokens from both doubled every completion count
        // (measured 2026-12-31: a 3-step tool exchange reported completion
        // 44/66/154 instead of the real 22/33/44). finishReason still comes
        // from whichever side reports it first.
        if (typeof data.reason === 'string' && data.reason) job.finishReason = data.reason === 'stop' ? 'stop' : data.reason;
        break;
      }
      case 'session.usage.updated':
        if (isObject(data.tokens)) job.sessionTokens = data.tokens;
        break;
      case 'session.execution.failed':
      case 'session.step.failed':
        if (!job.error) {
          const detail = data.error ?? data;
          log(`session failure: ${JSON.stringify(detail).slice(0, 400)}`);
          job.error = mapProviderError(detail, job);
        }
        break;
      case 'session.execution.interrupted':
        if (!job.error) job.error = failure(499, 'aborted', 'The turn was interrupted.');
        break;
      default:
        if (event.type === 'adapter.debug') {
          const seen = job.debugSeen || (job.debugSeen = new Set());
          const key = String(data.messages) + ':' + String(data.system);
          if (!seen.has(key) && seen.size < 4) {
            seen.add(key);
            log(`plugin sees tools=${JSON.stringify(data.tools)} messages=${data.messages} system=${data.system}`);
          }
        }
        break;
    }
  }

  /*
   * OpenCode reports a step's tokens as the *uncached* input plus the prompt
   * cache it read and wrote (measured 2026-11-22: input 170, cache.read 37,632,
   * cache.write 0). A gateway that forwards only `input` tells the client a
   * 38k-token request used 170 tokens, so the client's context meter counts the
   * small uncached delta, jumps to a different number on every message and
   * never grows. The prompt the model actually saw is input + cache.read +
   * cache.write; the cache hit is also exposed as
   * `prompt_tokens_details.cached_tokens`, which is OpenAI's own shape for it.
   * A payload that already states `prompt_tokens`/`prompt` is taken verbatim,
   * because those providers include cache hits in the number.
   */
  function mergeTokens(current, next) {
    const read = (value, keys) => {
      for (const key of keys) if (Number.isSafeInteger(value?.[key])) return value[key];
      return null;
    };
    const explicitPrompt = read(next, ['prompt_tokens', 'prompt']);
    const input = read(next, ['input', 'inputTokens']);
    const cacheRead = Number.isSafeInteger(next?.cache?.read) ? next.cache.read : null;
    const cacheWrite = Number.isSafeInteger(next?.cache?.write) ? next.cache.write : null;
    const reportedCached = read(next, ['cached_tokens'])
      ?? (Number.isSafeInteger(next?.prompt_tokens_details?.cached_tokens) ? next.prompt_tokens_details.cached_tokens : null);
    const output = read(next, ['output', 'outputTokens', 'completion_tokens', 'completion']);
    const reasoning = read(next, ['reasoning', 'reasoningTokens']);
    let prompt = explicitPrompt;
    if (prompt === null && (input !== null || cacheRead !== null || cacheWrite !== null)) {
      prompt = (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
    }
    return {
      prompt: prompt ?? current?.prompt ?? null,
      completion: (current?.completion ?? 0) + (output ?? 0),
      reasoning: reasoning ?? current?.reasoning ?? null,
      cached: reportedCached ?? cacheRead ?? current?.cached ?? null,
    };
  }

  function pause(model, ms) {
    const until = Date.now() + Math.max(1000, ms);
    if (until > (cooldowns[model] || 0)) {
      cooldowns[model] = until;
      saveCooldowns(cooldownFile, cooldowns);
    }
    return Math.ceil(((cooldowns[model] || 0) - Date.now()) / 1000);
  }

  function remaining(model) {
    return Math.max(0, (cooldowns[model] || 0) - Date.now());
  }

  function mapProviderError(value, job = null) {
    const model = job?.model || 'this model';
    const text = typeof value === 'string' ? value : JSON.stringify(value ?? {});
    const retryMs = Number(value?.retryAfterMs);
    const channelJob = !!job?.channelLease;
    const wait = ms => (Number.isFinite(ms) && ms > 0 ? describeWait(ms) : 'a while');
    /*
     * A region block is permanent for this machine, not a quota that resets:
     * pausing it would hide the truth and fill the dashboard with a countdown
     * that never ends, so it is reported as-is and never retried.
     */
    if (/RegionError|not available in your (country|region)/i.test(text)) {
      return failure(403, 'region_blocked',
        `OpenCode does not offer ${model} in this country. This is a permanent block, so the adapter does not pause or retry it. Pick a different model.`);
    }
    if (/free.?usage.?limit|free-limit|FreeUsageLimitError/i.test(text)) {
      const ms = Number.isFinite(retryMs) && retryMs > 0 ? retryMs : channelJob ? Math.max(60000,(Math.floor(Date.now()/86400000)+1)*86400000-Date.now()+900000) : cooldownMs;
      const retryAfter = channelJob ? Math.ceil(ms/1000) : pause(model, ms);
      return failure(429, 'quota',
        `OpenCode reported a free usage limit for ${model}; the cause may also be request eligibility.`,
        { retryAfter, retryAfterEstimated:!(Number.isFinite(retryMs)&&retryMs>0) });
    }
    if (/(rate.?limit|quota|usage.?limit)/i.test(text) || Number(value?.status) === 429) {
      const ms = Number.isFinite(retryMs) && retryMs > 0 ? retryMs : cooldownMs;
      if (channelJob) return failure(429, 'rate_limited', `OpenCode rate-limited ${model}; the cause is not confirmed as a channel quota.`, { retryAfter: Math.ceil(ms / 1000) });
      const retryAfter = pause(model, ms);
      return failure(429, 'quota', `OpenCode is rate-limiting ${model}; the adapter paused that model for ${wait(ms)} instead of retrying.`, { retryAfter });
    }
    if (/abuse/i.test(text)) {
      const retryAfter = channelJob ? Math.ceil(cooldownMs / 1000) : pause(model, cooldownMs);
      return failure(503, 'edge_block', channelJob ? 'OpenCode refused this connection (anti-abuse); it was not retried.' : 'OpenCode refused this machine (anti-abuse). The adapter paused that model instead of retrying.', { retryAfter });
    }
    if (/free.?tier|FreeTier/i.test(text)) {
      const retryAfter = channelJob ? Math.ceil(Math.min(cooldownMs, 60000) / 1000) : pause(model, Math.min(cooldownMs, 60000));
      return failure(503, 'free_tier_gate', 'OpenCode refused: the free tier must be used from inside OpenCode. Open the app once, confirm a free model answers, then retry.', { retryAfter });
    }
    if(channelJob && /provider\.transport/i.test(text) && /ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ETIMEDOUT|ENETUNREACH/i.test(text))return failure(502,'channel_transport_error','The channel connection failed before the request completed.');
    if (/Variant unavailable/i.test(text)) {
      const detailMessage = typeof value?.message === 'string' && value.message.trim() ? value.message.trim() : null;
      return failure(400, 'variant_unavailable', detailMessage ? `OpenCode rejected the reasoning effort: ${detailMessage}` : `OpenCode does not offer this reasoning effort for ${model}.`);
    }
    if (/not.?found|unknown model|no-route|model.*unavailable/i.test(text)) return failure(400, 'model_gone', 'OpenCode reported that the model is not available.');
    if (/provider\.invalid-request|invalid image data|invalid_request_error/i.test(text)) {
      const detailMessage = typeof value?.message === 'string' && value.message.trim() ? value.message.trim() : null;
      return failure(400, 'invalid_request', detailMessage ? `OpenCode rejected this request: ${detailMessage}` : 'OpenCode rejected this request as invalid.');
    }
    return failure(502, 'upstream_error', 'OpenCode could not complete this request.');
  }

  /* ------------------------------------------------------------- jobs */

  async function probeFreeLane(job, proxy) {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'oc-adapter-quota-probe-'));
    const env={...process.env,HTTPS_PROXY:proxy,HTTP_PROXY:proxy,NO_PROXY:'127.0.0.1,localhost,::1',NO_COLOR:'1',OPENCODE_PERMISSION:JSON.stringify({'*':'deny',external_directory:'deny'})};
    for(const k of ['PWD','OLDPWD','INIT_CWD','OC_ADAPTER_BRIDGE','OC_ADAPTER_TOKEN','ALL_PROXY','https_proxy','http_proxy','all_proxy'])delete env[k];env.no_proxy=env.NO_PROXY;
    const args=['run','--standalone','--archived','--title','gateway','--format','json','--model',job.providerID+'/'+job.modelID,'Reply with exactly OK'];
    return await new Promise(resolve=>{let settled=false,out='',child;const finish=v=>{if(settled)return;settled=true;clearTimeout(timer);resolve(v)};try{child=spawn(executable,args,{cwd:dir,env,windowsHide:true,stdio:['ignore','pipe','pipe']});job.probeChild=child;}catch{return resolve('unknown')}
      child.stdout.setEncoding('utf8');child.stdout.on('data',x=>{if(out.length<65536)out+=x.slice(0,65536-out.length)});child.stderr.resume();child.once('error',()=>finish('unknown'));child.once('exit',()=>{if(job.probeChild===child)job.probeChild=null;if(/FreeUsageLimitError|provider\.free-limit/i.test(out))finish('quota');else if(/"type"\s*:\s*"text"/.test(out))finish('available');else finish('unknown')});const timer=setTimeout(()=>{try{child.kill()}catch{}finish('unknown')},45000);timer.unref?.();
    });
  }

  function handleStdout(job, line) {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (!isObject(event)) return;
    touch(job, idleMs);
    if (event.type === 'text' && typeof event.part?.text === 'string') {
      job.parts += event.part.text;
    } else if (event.type === 'reasoning' && typeof event.part?.text === 'string') {
      job.partReasoning += event.part.text;
    } else if (event.type === 'step_finish') {
      const tokens = event.part?.tokens;
      if (isObject(tokens)) {
        // mergeTokens reads input/output/reasoning and the prompt cache.
        job.tokens = mergeTokens(job.tokens, tokens);
      }
      if (typeof event.part?.reason === 'string' && event.part.reason) {
        job.finishReason = event.part.reason === 'stop' ? 'stop' : event.part.reason;
      }
    } else if (event.type === 'error') {
      if (!job.error) {
        const detail = event.error ?? event;
        log(`upstream error: ${JSON.stringify(detail).slice(0, 400)}`);
        job.error = mapProviderError(detail, job);
      }
    }
    if(job.parts.length+job.partReasoning.length>4*1024*1024)failJob(job,failure(502,'stream_buffer_overflow','The model output exceeded the bounded buffer.'));
  }

  /*
   * Bind a turn to the live lane. A manager with rebind() moves a stale lease
   * to the current lane and counts the turn there; a minimal stub without it
   * still works through acquire().
   */
  async function bindChannel(job){
    const lease = channels.rebind ? await channels.rebind(job.channelLease, job) : await channels.acquire();
    if(!channels.rebind) channels.recordCall?.(lease.id);
    return lease;
  }

  async function spawnChild(job) {
    if(channels && job.providerID==='opencode'){
      try{job.channelLease=await bindChannel(job);job.channelId=job.channelLease.id;if(job.closed){job.channelLease.release();job.channelLease=null;return;}}
      catch(e){failJob(job,failure(e.status||503,e.type||'channel_unavailable',e.message,{retryAfter:e.retryAfter}));return;}
    }
    const modelRef = job.providerID + '/' + job.modelID + (job.variant ? '#' + job.variant : '');
    /*
     * A gated free model is validated upstream as agent-shaped traffic: it wants
     * the CLI's own system prompt, its <env> block and an agent tool list. The
     * adapter's private agent replaces that prompt, so a captured request was
     * 12,162 characters instead of the 19,484 the CLI sends on its own. For
     * those models the child therefore runs the built-in agent and the plugin
     * appends the client's instructions after the official prompt.
     */
    // Without --title the CLI sends a second upstream request, through the same
    // lane, just to name the session (the probe above does the same).
    const args = ['run', '--standalone', '--archived', '--title', 'gateway', '--format', 'json', '--model', modelRef];
    if (job.modelVision) args.push('--file', path.join(runtimeDir, '.opencode', 'vision-seed.png'));
    if (!job.builtinAgent) args.push('--agent', agent);
    const permission = { '*': 'deny', external_directory: 'deny' };
    for (const tool of job.request.tools) permission[tool.wireName] = 'allow';
    if (webSearch) permission.gateway_web_search = 'allow';
    const env = {
      ...process.env,
      OC_ADAPTER_BRIDGE: `http://127.0.0.1:${port}`,
      OC_ADAPTER_TOKEN: job.token,
      OPENCODE_PERMISSION: JSON.stringify(permission),
      NO_COLOR: '1',
    };
    if(job.channelLease){env.HTTPS_PROXY=job.channelLease.proxy;env.HTTP_PROXY=job.channelLease.proxy;env.NO_PROXY='127.0.0.1,localhost,::1';delete env.ALL_PROXY;delete env.https_proxy;delete env.http_proxy;delete env.all_proxy;env.no_proxy=env.NO_PROXY;}
    // OpenCode v2.3.2 derives its project directory from PWD, not from the real
    // process cwd (verified 2026-11-22: a child started with cwd=<runtime> but
    // PWD=<adapter folder> loaded the adapter's AGENTS.md and MCP servers and
    // never discovered the runtime plugin, yielding 502 plugin_unavailable).
    // A shell's cwd variables must never reach the child.
    for (const key of ['PWD', 'OLDPWD', 'INIT_CWD']) delete env[key];
    let child;
    try {
      child = spawnImpl(executable, args, { cwd: runtimeDir, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      log(`child cwd=${runtimeDir} pid=${child.pid}`);
    } catch {
      failJob(job, failure(503, 'opencode_start_failed', 'Could not start the OpenCode CLI.'));
      return;
    }
    job.child = child;
    log(`spawned ${modelRef} (agent ${job.builtinAgent ? 'built-in' : agent}${job.keepNative ? ', native tools' : ''})`);
    let buffer = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', data => {
      buffer += data;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        if (line) handleStdout(job, line);
      }
      if (buffer.length > 4 * 1024 * 1024) buffer = '';
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', data => {
      if (stderr.length < 4096) stderr += data;
    });
    child.once('error', () => failJob(job, failure(503, 'opencode_start_failed', 'Could not start the OpenCode CLI.')));
    child.once('exit', async code => {
      if (job.closed) return;
      if (!job.configReady) {
        const detail = stderr.trim().replace(/\s+/g, ' ').slice(0, 240);
        failJob(job, failure(502, 'plugin_unavailable',
          'The OpenCode bridge plugin did not load, so the request was never sent to a model.'
          + (detail ? ' OpenCode said: ' + detail : '')));
        return;
      }
      if(job.error?.type==='channel_transport_error' && job.channelLease && !job.request?.res?.headersSent && !job.pending.size && !job.deltas && job.networkRetries<5){
        channels.recordUsage?.(job.channelId,null);job.channelLease.release();job.channelLease=null;job.channelId=null;job.networkRetries++;job.error=null;job.configReady=false;job.parts='';job.text='';job.reasoning='';job.partReasoning='';job.tokens=null;job.finishReason=null;log('Retrying transient channel connection failure before response');void spawnChild(job);return;
      }
      if(job.error?.type==='quota' && job.channelLease && !job.request?.res?.headersSent && !job.pending.size && !job.deltas){
        try{
          // A free-limit response may be an eligibility/shape refusal. Confirm
          // against a fresh official CLI probe before treating a lane as spent.
          // When another conversation already confirmed this lane, skip the
          // probe: it would run on a tunnel that is being rotated anyway.
          const known=channels.isLimited?.(job.channelLease.id)===true;
          const check=known?'quota':(quotaProbe?await quotaProbe({job,proxy:job.channelLease.proxy}):await probeFreeLane(job,job.channelLease.proxy));
          if(job.closed)return;
          const previous=job.channelLease;
          if(check==='quota'){
            channels.markLimited(previous.id,job.error.retryAfter,'provider_limit_confirmed_by_cli',job.error.retryAfterEstimated);gate?.limited(previous.id);
            if(job.channelAttempts<channelRetries){channels.recordUsage?.(job.channelId,null);previous.release();job.channelLease=null;job.channelId=null;job.channelAttempts++;job.error=null;job.configReady=false;job.parts='';job.text='';job.reasoning='';job.partReasoning='';job.tokens=null;job.finishReason=null;log('Confirmed channel limit; retrying safely before response');void spawnChild(job);return;}
            job.error=failure(429,'channels_retry_exhausted','Several channels reported limits. Retry later; the next request can use another available channel.',{retryAfter:job.error.retryAfter});
          }
          // The probe passed: either this lane can no longer serve a request this
          // large, or the request itself is refused. One other lane tells them
          // apart (see served()). Never walk further: on 2027-01-01 a client's
          // refused title requests crossed twenty lanes each.
          if(check==='available'){
            if(!job.refusedLanes&&job.channelAttempts<channelRetries){job.refusedLanes=new Set([previous.id]);job.suspectLane=previous.id;gate?.done(job);channels.recordUsage?.(job.channelId,null);previous.release();job.channelLease=null;job.channelId=null;job.channelAttempts++;job.error=null;job.configReady=false;job.parts='';job.text='';job.reasoning='';job.partReasoning='';job.tokens=null;job.finishReason=null;log('Probe passed but request was refused; trying one other lane');void spawnChild(job);return;}
            job.error=failure(413,'request_shape_refused','OpenCode\'s free tier refused this request on two channels although a small probe passed on them. The refusal follows the request\'s shape or contents, not the channel, so retrying now on the same conversation will not help: start a new conversation.');
          }
          else if(check!=='quota')job.error=failure(503,'quota_unverified','OpenCode reported a limit, but it could not be distinguished from request eligibility or a network failure.');
        }catch(e){job.error=failure(503,'quota_unverified','Could not safely verify the provider limit.');}
      }
      if (job.error) { failJob(job, job.error); return; }
      if ([...job.pending.values()].some(call => call.announced)) {
        failJob(job, failure(502, 'tool_interrupted', 'OpenCode exited while waiting for a tool result.'));
        return;
      }
      const text = job.parts || job.text;
      const reasoning = job.partReasoning || job.reasoning;
      if (code === 0 && (text || reasoning)) {
        cleanup(job);
        settle(job, { text, reasoning, usage: job.tokens, finishReason: job.finishReason || 'stop' });
      } else {
        const detail = stderr.trim().replace(/\s+/g, ' ').slice(0, 240);
        failJob(job, failure(502, 'empty_response', 'OpenCode returned no assistant response.' + (detail ? ' ' + detail : '')));
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end('Respond to the current request.');
    if (hardMs > 0) {
      job.hard = setTimeout(() => failJob(job, failure(504, 'timeout', `The turn exceeded the configured ${Math.round(hardMs / 1000)}s cap.`)), hardMs);
      job.hard.unref?.();
    }
  }

  /* ---------------------------------------------------------- public API */

  function newJob(request, res, requestId) {
    const token = crypto.randomBytes(24).toString('hex');
    const slash = request.model.indexOf('/');
    const fallbackProvider = slash > 0 ? request.model.slice(0, slash) : 'opencode';
    const fallbackModel = slash > 0 ? request.model.slice(slash + 1) : request.model;
    const job = {
      token,
      requestId,
      completionId: 'chatcmpl-' + crypto.randomBytes(12).toString('hex'),
      created: Math.floor(Date.now() / 1000),
      model: request.model,
      providerID: request.providerID || fallbackProvider,
      modelID: request.modelID || fallbackModel,
      modelVision: request.modelVision,
      variant: request.variant,
      systemMode: request.systemMode || 'replace',
      keepNative: request.keepNative === true,
      builtinAgent: request.keepNative === true && (request.systemMode || 'replace') === 'append',
      request: { res, stream: request.stream, includeUsage: request.includeUsage, tools: request.tools, aliases: request.aliases, messages: request.messages, system: request.system, options: request.options },
      lastRequest: null,
      pending: new Map(),
      toolNames: new Set(request.tools.map(tool => tool.wireName)),
      clientByWire: new Map(request.tools.map(tool => [tool.wireName, tool.clientName])),
      text: '',
      reasoning: '',
      parts: '',
      partReasoning: '',
      deltas: 0,
      tokens: null,
      sessionTokens: null,
      finishReason: null,
      error: null,
      streaming: false,
      waiting: false,
      heartbeat: null,
      idle: null,
      publishTimer: null,
      child: null,
      closed: false,
      configReady: false,
      channelLease: null,
      channelId: null,
      channelAttempts: 0,
      networkRetries: 0,
      searches: 0,
      everPublishedTool: false,
      probeChild: null,
      startedAt: Date.now(),
    };
    job.lastRequest = job.request;
    jobs.set(token, job);
    return job;
  }

  function waitFor(job) {
    return new Promise(resolve => {
      const request = job.request;
      const original = request.res;
      request.resolve = resolve;
      original.once('close', () => {
        if (original.writableEnded) return;
        if (job.request && job.request.res === original) {
          if(job.channelId != null) channels?.recordUsage?.(job.channelId, null);
          job.request = null;
          clearTimeout(job.idle);
          stopHeartbeat(job);
          resolve({ status: 499, ok: false, usage: null, errorType: 'client_disconnected' });
          cleanup(job);
          try { job.child?.kill(); } catch {}
        }
      });
    });
  }

  async function complete(body, res, requestId) {
    await ready;
    const titleOnly = !(body.tools?.length) && localSessionTitle(body.messages);
    if (titleOnly) {
      const wantsStream = body.stream === true;
      log(`local session title (${titleOnly.length} chars); no upstream request`);
      if (wantsStream) {
        const completionId = 'chatcmpl-' + crypto.randomBytes(12).toString('hex');
        const created = Math.floor(Date.now() / 1000);
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' });
        res.write('data: ' + JSON.stringify({
          id: completionId, object: 'chat.completion.chunk', created, model: body.model,
          choices: [{ index: 0, delta: { role: 'assistant', content: titleOnly }, finish_reason: null }],
        }) + '\n\n');
        res.write('data: ' + JSON.stringify({
          id: completionId, object: 'chat.completion.chunk', created, model: body.model,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        }) + '\n\n');
        res.end('data: [DONE]\n\n');
      } else {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify({
          id: 'chatcmpl-' + crypto.randomBytes(12).toString('hex'), object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: titleOnly }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } },
        }));
      }
      return { status: 200, ok: true, usage: { prompt: 0, completion: 0, total: 0 }, finishReason: 'stop' };
    }
    const request = validate(body);
    // OPENCODE_DEBUG_HISTORY: content-free shape of each request and its usage.
    const traced = (job, routed, waiting) => {
      if (!historyDebug) return waiting;
      try { job.historyHead = historyDebug.request({ requestId, body, routed, previous: routed === 'continuation' ? job.historyHead : null }); } catch {}
      return waiting.then(result => {
        try { historyDebug.response({ requestId, model: request.model, stream: request.stream, includeUsage: request.includeUsage, result }); } catch {}
        return result;
      });
    };

    let toolResults = request.messages.filter(message => message.role === 'tool' && calls.has(message.tool_call_id));
    // A running child keeps the model and tools it started with. A client may change either between
    // a tool call and its result, and the request already holds the whole conversation, so the old
    // child is dropped and the request is answered in a new session like any new turn.
    const owner = calls.get(toolResults[0]?.tool_call_id);
    if (owner && !owner.closed && !owner.request && toolResults.every(message => calls.get(message.tool_call_id) === owner)) {
      const nextTools = new Set(request.tools.map(tool => tool.wireName));
      const changed = owner.model !== request.model ? 'model'
        : nextTools.size !== owner.toolNames.size || [...nextTools].some(name => !owner.toolNames.has(name)) ? 'tool list' : null;
      if (changed) {
        log(`continuation starts a new session: the ${changed} changed`);
        try { owner.child?.kill(); } catch {}
        cleanup(owner);
        toolResults = [];
      }
    }
    if (toolResults.length) {
      const owners = new Set(toolResults.map(message => calls.get(message.tool_call_id)));
      if (owners.size !== 1) throw failure(409, 'tool_session_mismatch', 'Tool results belong to different conversations.');
      const job = [...owners][0];
      if (job.closed) throw failure(410, 'tool_session_expired', 'The conversation that asked for this tool result has expired. Start a new turn.');
      if (job.request) throw failure(409, 'session_busy', 'This conversation is already waiting for a response.');
      const announced = [...job.pending.values()].filter(call => call.announced);
      const byId = new Map(toolResults.map(message => [message.tool_call_id, message]));
      if (!announced.length || announced.some(call => !byId.has(call.id))) {
        throw failure(400, 'missing_tool_result', 'A result is required for every tool call in the previous response.');
      }
      const nextRequest = { res, stream: request.stream, includeUsage: request.includeUsage, tools: request.tools, aliases: request.aliases, messages: request.messages, system: request.system, options: request.options };
      if(channels && job.providerID==='opencode'){
        try{job.channelLease=await bindChannel(job);job.channelId=job.channelLease.id;}
        catch(e){throw failure(e.status||503,e.type||'channel_unavailable',e.message,{retryAfter:e.retryAfter});}
      }
      job.request = nextRequest;
      job.lastRequest = nextRequest;
      job.waiting = false;
      job.searches = 0;
      job.refusedLanes = null;
      job.suspectLane = null;
      job.text = '';
      job.reasoning = '';
      job.parts = '';
      job.partReasoning = '';
      job.deltas = 0;
      job.finishReason = null;
      job.error = null;
      const waiting = waitFor(job);
      for (const call of announced) {
        const message = byId.get(call.id);
      const value = typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? '');
        job.pending.delete(call.id);
        calls.delete(call.id);
        if (!call.reply.writableEnded) {
          call.reply.writeHead(200, { 'content-type': Array.isArray(message.content) ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8' });
          call.reply.end(value);
        }
      }
      touch(job, idleMs);
      return traced(job, 'continuation', waiting);
    }

    const wait = channels && request.providerID==='opencode' ? 0 : remaining(request.model);
    if (wait > 0) {
      throw failure(429, 'quota',
        `The adapter is paused for ${request.model} after a rate limit; about ${describeWait(wait)} left. Another model keeps working.`,
        { retryAfter: Math.ceil(wait / 1000) });
    }
    const running = jobs.size;
    if (running >= (typeof maxJobs === 'function' ? maxJobs() : maxJobs)) throw failure(429, 'local_capacity', 'The OpenCode transport is busy; try again shortly.');

    const job = newJob(request, res, requestId);
    const waiting = waitFor(job);
    touch(job, idleMs);
    void spawnChild(job);
    return traced(job, 'new_job', waiting);
  }

  function close() {
    for (const job of [...jobs.values()]) {
      if (job.request) settle(job, { error: failure(503, 'shutdown', 'The adapter is shutting down.') });
      try { job.child?.kill(); } catch {}
      cleanup(job);
    }
    ipc.close();
    closed = true;
  }

  function status() {
    const running = [...jobs.values()].filter(job => !job.waiting).length;
    const paused = {};
    let cooldownMs = 0;
    for (const [model, until] of Object.entries(cooldowns)) {
      const left = until - Date.now();
      if (left > 0) { paused[model] = left; cooldownMs = Math.max(cooldownMs, left); }
    }
    return {
      port,
      active: running,
      jobs: jobs.size,
      waitingForTools: jobs.size - running,
      lane: gate ? gate.status(channels.active) : null,
      cooldownMs,
      cooldowns: paused,
      executable,
      installed: fs.existsSync(executable),
    };
  }

  function clearCooldown(model) {
    if (typeof model === 'string' && model) delete cooldowns[model];
    else cooldowns = {};
    saveCooldowns(cooldownFile, cooldowns);
    return status().cooldowns;
  }

  return { complete, close, status, validate, clearCooldown, remaining, laneGate: gate };
}

module.exports = { createTransport, validate, describeWait, containsImages, localSessionTitle };
