'use strict';
/*
 * Request-shape diagnostics, off unless OPENCODE_DEBUG_HISTORY=1. One JSON line
 * per chat request (sizes, roles, routing) and one per response (usage as the
 * adapter returned it). Message content is never written: only lengths, roles,
 * indexes and an 8-character hash used to compare the head of the history.
 */
const fs = require('node:fs');
const crypto = require('node:crypto');

const MAX_BYTES = 5 * 1024 * 1024;
const ROLE = { system: 's', developer: 'd', user: 'u', assistant: 'a', tool: 't' };

const contentText = content => content == null ? '' : typeof content === 'string' ? content : JSON.stringify(content);
const chars = message => contentText(message?.content).length + (message?.tool_calls ? JSON.stringify(message.tool_calls).length : 0);

function createHistoryDebug(file, env = process.env) {
  if (!file || env.OPENCODE_DEBUG_HISTORY !== '1') return null;
  const write = record => {
    try { if (fs.statSync(file).size > MAX_BYTES) fs.truncateSync(file, 0); } catch {}
    try { fs.appendFileSync(file, JSON.stringify(record) + '\n'); } catch {}
  };
  const fingerprints = messages => messages.slice(0, 3)
    .map(m => crypto.createHash('sha1').update(String(m?.role) + '\0' + contentText(m?.content)).digest('hex').slice(0, 8));

  function request({ requestId, body, routed, previous }) {
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    const sizes = messages.map((m, index) => ({ role: String(m?.role), index, chars: chars(m) }));
    const byRole = {};
    let total = 0;
    for (const s of sizes) { byRole[s.role] = (byRole[s.role] || 0) + s.chars; total += s.chars; }
    const head = fingerprints(messages);
    write({
      ts: new Date().toISOString(),
      event: 'request',
      requestId,
      model: body?.model,
      routed,
      stream: body?.stream === true,
      body_bytes: Buffer.byteLength(JSON.stringify(body ?? null)),
      messages: messages.length,
      roles: messages.map(m => ROLE[m?.role] || '?').join(' '),
      chars_by_role: byRole,
      chars_total: total,
      est_prompt_tokens: Math.round(total / 4),
      largest: [...sizes].sort((a, b) => b.chars - a.chars).slice(0, 5),
      last3: sizes.slice(-3),
      head_same_as_previous: previous ? previous.length === head.length && previous.every((h, i) => h === head[i]) : 'n/a',
    });
    return head;
  }

  function response({ requestId, model, stream, includeUsage, result }) {
    const usage = result?.usage || null;
    write({
      ts: new Date().toISOString(),
      event: 'response',
      requestId,
      model,
      status: result?.status ?? null,
      // A stream without stream_options.include_usage sends no usage to the client.
      usage_sent_to_client: !!usage && (!stream || includeUsage === true),
      prompt_tokens: usage?.prompt ?? null,
      completion_tokens: usage?.completion ?? null,
      total_tokens: usage?.total ?? null,
      cached_tokens: usage?.cached ?? null,
      finish_reason: result?.finishReason ?? null,
      error: result?.ok === false ? result.errorType || null : null,
    });
  }

  return { request, response };
}

module.exports = { createHistoryDebug };
