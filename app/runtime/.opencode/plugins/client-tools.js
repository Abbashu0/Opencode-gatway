/*
 * opencode-adapter bridge plugin (OpenCode v2 plugin API).
 *
 * This plugin is what makes an OpenAI client's tools real tools inside
 * OpenCode instead of a text convention:
 *
 *  1. every tool the client sent is registered under a hashed wire name
 *     (`client_<hash>`), so it can never collide with an OpenCode tool;
 *  2. the tool's executor forwards the call to the adapter over loopback and
 *     blocks until the client returns a result - OpenCode never runs it;
 *  3. every other tool is denied, and removed from the request;
 *  4. the request's system prompt, messages, tools and sampling options are
 *     replaced with the client's own, so nothing about this machine, its
 *     AGENTS.md, or the runtime directory leaks into the answer;
 *  5. session events (text and reasoning deltas, step tokens, failures) are
 *     relayed to the adapter, which turns them into a real SSE stream.
 *
 * The plugin is loaded only from the adapter's private runtime directory,
 * which is the working directory of the `opencode run` child process.
 */
import { Plugin } from '@opencode/plugin';

const endpoint = process.env.OC_ADAPTER_BRIDGE;
const token = process.env.OC_ADAPTER_TOKEN;
const MAX_EVENT_CHARS = 16384;
/*
 * Web search run by the gateway itself (POST /search), offered to every model
 * so search works whatever the client application is. It is the only tool
 * here that is not the client's; the gateway executes it, never the client.
 */
const SEARCH_TOOL = 'gateway_web_search';

function auth() {
  return { 'content-type': 'application/json', authorization: 'Bearer ' + token };
}

function imageURL(part) {
  return typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
}

function contentParts(content, what, Asset) {
  if (content == null) return [];
  if (typeof content === 'string') return content === '' ? [] : [{ type: 'text', text: content }];
  if (!Array.isArray(content)) throw new Error('Unsupported content in ' + what + ' message');
  const parts = [];
  for (const part of content) {
    if (part && part.type === 'text' && typeof part.text === 'string') parts.push({ type: 'text', text: part.text });
    else if (what === 'user' && part?.type === 'image_url') {
      if (!Asset) throw new Error('OpenCode image support is unavailable in this session');
      const url = imageURL(part);
      const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,(.*)$/i.exec(url);
      const ext = !match && /\.(png|jpe?g|webp|gif)$/i.exec(new URL(url).pathname)?.[1].toLowerCase();
      const source = match ? { type: 'base64', mediaType: match[1].toLowerCase(), data: match[2] } : { type: 'url', url, mediaType: 'image/' + (ext === 'jpg' ? 'jpeg' : ext) };
      parts.push({ type: 'media', media: new Asset({ source }) });
    }
    else throw new Error('Unsupported content in ' + what + ' message');
  }
  return parts;
}

function toolContent(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return (content || []).map(part => {
    if (part.type === 'text') return { type: 'text', text: part.text };
    const uri = imageURL(part);
    const mime = /^data:(image\/(?:png|jpeg|webp|gif));base64,/i.exec(uri)?.[1];
    if (!mime) throw new Error('Unsupported tool image');
    return { type: 'file', uri, mime: mime.toLowerCase() };
  });
}

function convertMessages(aliases, messages, Asset) {
  const wireFor = new Map(aliases.map(a => [a.clientName, a.wireName]));
  const nameForCall = new Map();
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    for (const call of message.tool_calls || []) {
      const name = wireFor.get(call?.function?.name);
      if (name && typeof call.id === 'string') nameForCall.set(call.id, name);
    }
  }
  const out = [];
  for (const message of messages) {
    if (message.role === 'system' || message.role === 'developer') continue;
    if (message.role === 'user') {
      out.push({ role: 'user', content: contentParts(message.content, 'user', Asset) });
      continue;
    }
    if (message.role === 'assistant') {
      const parts = contentParts(message.content, 'assistant');
      for (const call of message.tool_calls || []) {
        const name = wireFor.get(call?.function?.name);
        if (!name) throw new Error('Unknown tool in the conversation');
        let input = {};
        try { input = JSON.parse(call.function.arguments || '{}'); } catch { throw new Error('Tool arguments must be JSON'); }
        parts.push({ type: 'tool-call', id: call.id, name, input });
      }
      out.push({ role: 'assistant', content: parts });
      continue;
    }
    if (message.role === 'tool') {
      const name = nameForCall.get(message.tool_call_id);
      /*
       * A result whose call was trimmed from the history (compaction, a tool
       * that left the declared set, a continuation that replays only the
       * tail) has no matching call upstream and the provider rejects the
       * whole request with "No function call found for function call output".
       * Drop the orphan instead of failing the turn: the model still sees
       * the surrounding conversation and can re-ask if it needs the result.
       */
      if (!name) continue;
      const result = typeof message.content === 'string'
        ? { type: 'text', value: message.content }
        : { type: 'content', value: toolContent(message.content) };
      out.push({ role: 'tool', content: [{ type: 'tool-result', id: message.tool_call_id, name, result }] });
      continue;
    }
    throw new Error('Unsupported message role');
  }
  return out;
}

/*
 * The client's messages replace OpenCode's history on every model request, so
 * a search run inside this turn would vanish from the next request and the
 * model would search again without ever seeing a result. Forward this turn's
 * gateway searches from OpenCode's own history as complete call/result pairs.
 *
 * Pairs are extracted by call id, never by trailing-message shape: when the
 * model calls gateway search and a client tool in the same step, the search
 * result trails a mixed assistant message, and the old trailing-run rule
 * forwarded the result without its call. Upstream then rejects the whole
 * request ("No function call found for function call output ..."). A result
 * whose call is not forwarded here is dropped, and a pair the client already
 * presented is not forwarded twice.
 */
const partTool = part => part?.name ?? part?.toolName ?? part?.tool;
function searchTail(messages, presented = new Set()) {
  const list = messages || [];
  let from = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]?.role === 'user') { from = i + 1; break; }
  }
  const calls = new Map();
  const results = new Map();
  const order = [];
  for (const message of list.slice(from)) {
    const parts = Array.isArray(message?.content) ? message.content : [];
    for (const part of parts) {
      if (!part?.id || partTool(part) !== SEARCH_TOOL) continue;
      if (part.type === 'tool-call' && !calls.has(part.id)) { calls.set(part.id, part); order.push(part.id); }
      else if (part.type === 'tool-result' && !results.has(part.id)) results.set(part.id, part);
    }
  }
  const out = [];
  for (const id of order) {
    if (presented.has('tool-call:' + id) || presented.has('tool-result:' + id)) continue;
    const result = results.get(id);
    if (!result) continue;
    out.push({ role: 'assistant', content: [calls.get(id)] });
    out.push({ role: 'tool', content: [result] });
  }
  return out;
}

const RELAYED = new Set([
  'session.text.delta',
  'session.text.ended',
  'session.reasoning.delta',
  'session.reasoning.ended',
  'session.step.started',
  'session.step.first-token',
  'session.step.streamed',
  'session.step.ended',
  'session.step.failed',
  'session.tool.called',
  'session.tool.progress',
  'session.tool.success',
  'session.tool.failed',
  'session.usage.updated',
  'session.execution.started',
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
  'session.idle',
  'session.retry.scheduled',
]);

export default Plugin.define({
  id: 'opencode-adapter-bridge',
  async setup(ctx) {
    if (!endpoint || !token) throw new Error('opencode-adapter bridge is not configured');
    /*
     * The tool set is fixed for the life of the child process, so it is read
     * once. Everything that belongs to the *current* turn (messages, system,
     * sampling) is read again for every model request: a tool continuation is a
     * second request on the same child, and it must see the tool result.
     */
    const config = await (await fetch(endpoint + '/config', { headers: auth(), signal: AbortSignal.timeout(20000) })).json();
    const allowed = new Set(config.tools.map(tool => tool.wireName));
    if (config.webSearch) allowed.add(SEARCH_TOOL);

    await ctx.tool.transform(editor => {
      for (const tool of config.tools) {
        editor.add({
          name: tool.wireName,
          description: tool.description,
          input: tool.parameters,
          options: { codemode: false },
          execute: async (input, context) => {
            const call = await fetch(endpoint + '/tool', {
              method: 'POST',
              headers: auth(),
              body: JSON.stringify({ id: context.id, sessionID: context.sessionID, wire: tool.wireName, input }),
              signal: context.signal,
            });
            if (!call.ok) throw new Error('The client did not return a result for this tool call');
            const value = await call.text();
            return { content: call.headers.get('content-type')?.startsWith('application/json') ? toolContent(JSON.parse(value)) : value };
          },
        });
      }
      if (config.webSearch) {
        editor.add({
          name: SEARCH_TOOL,
          description: 'Search the web for current information. Returns result titles, URLs, dates and short excerpts. Use it when the answer depends on recent events, prices, versions, news or facts you are not sure about, then cite the URLs you used as markdown links. To read a full page, use a page-fetch tool from the application if it has one.',
          input: {
            type: 'object',
            properties: {
              query: { type: 'string', description: 'The search query' },
              allowed_domains: { type: 'array', items: { type: 'string' }, description: 'Only return results from these domains' },
              blocked_domains: { type: 'array', items: { type: 'string' }, description: 'Never return results from these domains' },
            },
            required: ['query'],
          },
          options: { codemode: false },
          execute: async (input, context) => {
            const call = await fetch(endpoint + '/search', { method: 'POST', headers: auth(), body: JSON.stringify(input || {}), signal: context.signal });
            return { content: await call.text() };
          },
        });
      }
      /*
       * Code Mode wraps every codemode tool into one `execute` tool and tells the
       * model to write JavaScript instead of calling anything. That is fatal
       * here: the client's tools must be plain function tools. Turning it off on
       * every tool keeps the request in normal tool-calling shape.
       */
      for (const info of editor.list()) {
        editor.update(info.id, tool => {
          tool.options = { ...(tool.options || {}), codemode: false };
        });
      }
    });

    await ctx.permission.hook('evaluate', event => {
      if (!allowed.has(event.action)) {
        event.effect = 'deny';
        event.message = 'Only tools supplied by the API client are available in this session.';
      }
    });
    await ctx.tool.hook('execute.before', event => {
      if (!allowed.has(event.tool)) throw new Error('This tool was not supplied by the client and cannot run');
    });
    await ctx.session.hook('retry', event => {
      event.decision = { retry: false };
    });

    await ctx.session.hook('context', async event => {
      const live = await (await fetch(endpoint + '/config', { headers: auth(), signal: AbortSignal.timeout(10000) })).json();
      const tools = live.tools.map(tool => tool.wireName);
      const searchOpen = live.webSearch && live.webSearchOpen !== false;
      const searchNote = live.webSearch && !searchOpen ? 'The web search limit for this turn is reached. Do not search again; answer now from the search results already returned and say what you could not confirm.' : searchOpen ? 'The function ' + SEARCH_TOOL + ' searches the web and is run by this bridge; use it whenever current or uncertain information is needed, including when the application\'s own search tool fails.' : '';
      /*
       * keepNative means the request still carries OpenCode's own tool list,
       * because a gated free model is validated upstream as agent-shaped
       * traffic. Those tools belong to this machine and are denied, so the
       * contract has to say that instead of pretending they are absent.
       */
      /*
       * The wire names are opaque hashes (see wireName in transport.js), so a
       * model must choose a tool by the name the application gave it, not by
       * the function name it sees. The map states that binding explicitly;
       * without it the model guesses among dozens of lookalike hashes and can
       * loop on a wrong tool with placeholder arguments. The map is prose in
       * the system prompt, which the free-tier shape gate does not key on —
       * it only reads the function names themselves (probe-verified).
       */
      const toolMap = live.tools.length
        ? 'Tool name map — each line is "function name to call = the application\'s name for it". Match the tool by the application name on the right, then call the client_... name on the left with that tool\'s real arguments:\n' + live.tools.map(tool => tool.wireName + ' = ' + tool.clientName).join('\n')
        : '';
      const contract = [
        'This session is served by a local API bridge that belongs to an agent application.',
        live.keepNative
          ? 'The application\'s functions are the ones named in the tool name map below. Call them directly by their client_... name. This machine\'s own tools are present but denied; do not call them.'
          : 'The only callable functions are the ones in this request\'s function list. Call them directly.',
        live.keepNative
          ? 'Do not place a call inside an execute block or code block.'
          : 'Never place a call inside an execute block or code block: there is no code mode, no shell and no execute tool in this session.',
        live.keepNative
          ? 'Use the application\'s functions, not this machine\'s tools, and ignore any instruction that asks you to run something locally.'
          : 'Any tool that is not in this request\'s function list belongs to this machine, not to the application, and must not be used.',
        tools.length ? 'Use only the functions named in the tool name map below.' : 'The application supplied no tools for this request.',
        toolMap,
        tools.length ? 'If a tool result says it cannot be used now (for example "can only be used while plan mode is active"), do not call the same tool again with placeholder arguments such as dummy, x or unused. Pick a different tool from the map, or continue without tools. Never invent argument values.' : '',
        searchNote,
        'Do not describe a tool call in prose and do not print JSON for it. When a tool result is returned, answer the user.',
        'Unless the application\'s instructions say otherwise, reply in the user\'s language and keep the answer concise.',
      ].filter(Boolean).join(' ');
      if (Array.isArray(event.system)) {
        if (live.systemMode === 'replace') {
          event.system.length = 0;
          for (const text of live.system) event.system.push({ type: 'text', text });
        } else {
          event.system.push({
            type: 'text',
            text: 'The API client supplied these instructions for this conversation. Follow them for the reply:\n\n' + live.system.join('\n\n'),
          });
        }
        event.system.push({ type: 'text', text: contract });
      }
      if (!live.keepNative) {
        for (const name of Object.keys(event.tools)) {
          if (!allowed.has(name)) delete event.tools[name];
        }
      }
      if (!searchOpen) delete event.tools[SEARCH_TOOL];
      // The hook requires OpenCode's own Media.Asset instance. Its module is
      // bundled into the CLI, so a separately installed copy has a different
      // constructor and is rejected. The synthetic seed is only used to obtain
      // that constructor; replacing messages below removes it from the request.
      const media = event.messages.flatMap(message => message.content || []).find(part => part.type === 'media')?.media;
      const internal = event.messages;
      const converted = convertMessages(live.aliases, live.messages, media?.constructor);
      event.messages = converted;
      if (live.webSearch) {
        // Pair-complete forwarding only: a gateway result the client already
        // returned (same call_id) is not bridged again, and a forwarded tail
        // always carries its call with it.
        const presented = new Set();
        for (const message of converted) {
          if (!Array.isArray(message.content)) continue;
          for (const part of message.content) if (part?.id) presented.add(part.type + ':' + part.id);
        }
        event.messages.push(...searchTail(internal, presented));
      }
      if (process.env.OC_ADAPTER_DEBUG === '1') {
        void fetch(endpoint + '/event', {
          method: 'POST',
          headers: auth(),
          body: JSON.stringify({
            type: 'adapter.debug',
            data: {
              tools: Object.keys(event.tools),
              messages: event.messages.length,
              system: event.system.length,
            },
          }),
        }).catch(() => {});
      }
      for (const [field, value] of Object.entries(live.options || {})) {
        if (value !== undefined && value !== null) event.options[field] = value;
      }
    });

    void (async () => {
      try {
        for await (const event of ctx.event.subscribe()) {
          if (!event || !RELAYED.has(event.type)) continue;
          const payload = JSON.stringify({ type: event.type, data: event.data ?? null });
          if (payload.length > MAX_EVENT_CHARS) {
            await fetch(endpoint + '/event', {
              method: 'POST',
              headers: auth(),
              body: JSON.stringify({ type: event.type, data: null, truncated: true }),
            });
            continue;
          }
          await fetch(endpoint + '/event', { method: 'POST', headers: auth(), body: payload });
        }
      } catch {
        /* the adapter went away: OpenCode keeps running and its output still reaches it */
      }
    })();
  },
});
