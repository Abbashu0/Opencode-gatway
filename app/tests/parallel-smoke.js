'use strict';
/*
 * Live check that several turns really run at once (no hidden serialisation).
 * Sends N tiny parallel turns to the running gateway and records the highest
 * queue.active seen in /health. Usage: node tests/parallel-smoke.js [n]
 */
const path = require('node:path');
const config = require(process.env.OPENCODE_ADAPTER_CONFIG || path.join(__dirname, '..', 'config.json'));
const base = `http://${config.host}:${config.port}`;
const H = { authorization: 'Bearer ' + config.apiKey, 'content-type': 'application/json' };
const n = Number(process.argv[2]) || 6;
const model = process.env.SMOKE_MODEL || 'deepseek-v4.1-flash-free';
(async () => {
  let peak = 0, done = false;
  const poll = (async () => { while (!done) { try { const h = await (await fetch(base + '/health', { headers: H })).json(); peak = Math.max(peak, h.queue?.active || 0); } catch {} await new Promise(r => setTimeout(r, 250)); } })();
  const one = async i => { try { const r = await fetch(base + '/v1/chat/completions', { method: 'POST', headers: H, body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply with exactly: OK ' + i }], max_completion_tokens: 64 }), signal: AbortSignal.timeout(240000) }); await r.text(); return r.status; } catch { return 'ERR'; } };
  const t0 = Date.now();
  const statuses = await Promise.all(Array.from({ length: n }, (_, i) => one(i)));
  done = true; await poll;
  const ok = statuses.filter(s => s === 200).length;
  console.log(`parallel turns: ${ok}/${n} OK in ${Date.now() - t0} ms, peak running ${peak}`, statuses.join(','));
  if (peak < 2 || ok < 1) { console.error('FAIL: turns did not run in parallel'); process.exitCode = 1; }
})();
