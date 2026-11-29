/*
 * Render the TUI to plain text, without a terminal.
 *
 *   node_modules/@oven/bun-windows-x64/bin/bun.exe tests/dashboard-preview.mjs [width] [today|history|logs|channels] [--live] [--no-catalogue]
 *
 * OpenTUI needs its native render library, which only Bun loads here, so this
 * is the way to inspect the dashboard from a script. It builds a synthetic
 * state, or reads the running adapter with --live, and prints the captured
 * frame for one page.
 */
import fs from 'node:fs';
import { createTestRenderer } from '@opentui/core/testing';
import { createDashboard } from '../lib/opentui-dashboard.mjs';
import pricing from '../lib/pricing.js';

const width = Number(process.argv[2]) || 149;
const page = process.argv[3] || 'today';
const live = process.argv.includes('--live');
const noCatalogue = process.argv.includes('--no-catalogue');

const now = Date.now();
const models = [
  { id: 'deepseek-v4.1-flash-free', name: 'deepseek-v4.1-flash-free', free: true, tools: true, context: 200000, output: 32000 },
  { id: 'hy4-flash-free', name: 'hy4-flash-free', free: true, tools: true, context: 1048576, output: 65536 },
  { id: 'mimo-v2.6-flash-free', name: 'mimo-v2.6-flash-free', free: true, tools: true, context: 200000, output: 32000 },
  { id: 'nemotron-3.5-lightning-free', name: 'nemotron-3.5-lightning-free', free: true, tools: true, context: 262144 },
];
/* hy4 is priced at the Tencent list rate, but only one of its turns carries a stored cost, so the partial (*) marker stays visible. */
const deepseekCost = 11 * (pricing.requestCostNano('deepseek-v4.1-flash-free', { prompt: 16000, completion: 700, cached: 14000 }, now) || 0);
const hy4Cost = 485306; // the live hy4 turn recorded on 2026-11-22
const perModel = {
  'deepseek-v4.1-flash-free': { requests: 11, completed: 10, failed: 1, totalTokens: 16700, totalReported: 11, promptTokens: 16000, promptReported: 11, completionTokens: 700, completionReported: 11, cachedTokens: 14000, cacheKnownPromptTokens: 16000, cacheReported: 11, reasoningTokens: 20, reasoningReported: 11, costNanoUsd: deepseekCost, costReported: 11 },
  'hy4-flash-free': { requests: 17, completed: 17, failed: 0, totalTokens: 57600, totalReported: 17, promptTokens: 52000, promptReported: 17, completionTokens: 5600, completionReported: 17, cachedTokens: 43000, cacheKnownPromptTokens: 52000, cacheReported: 15, reasoningTokens: 210, reasoningReported: 17, costNanoUsd: hy4Cost, costReported: 1 },
};
const events = Array.from({ length: 26 }, (_, index) => {
  const failed = index === 4;
  return {
    at: now - (25 - index) * 21000,
    text: 'hy4-flash-free · ' + (failed ? 'failed · upstream HTTP 429 · 82ms · quota' : 'completed · HTTP 200 · ' + (2400 + index * 90) + 'ms · finish=stop'),
    level: failed ? 'error' : 'info',
    totalTokens: failed ? null : 7900 + index * 40,
    tps: failed ? null : 33.2 + index,
    ttftMs: failed ? null : 1650 + index * 15,
    costNanoUsd: failed ? null : 1215768 + index * 5000,
  };
});
const day = '2026-11-22';
const bucket = (requests, input, cached, output, costNanoUsd = 0, costReported = 0) => ({
  requests, completed: requests, failed: 0, promptTokens: input, completionTokens: output, totalTokens: input + output,
  promptReported: requests, completionReported: requests, totalReported: requests, reasoningTokens: 40, reasoningReported: requests,
  reported: requests, partial: 0, unreported: 0, cachedTokens: cached, cacheKnownPromptTokens: input, cacheReported: requests,
  costNanoUsd, costReported,
  perModel: costReported ? { 'deepseek-v4.1-flash-free': { ...perModel['deepseek-v4.1-flash-free'], requests: costReported, completed: costReported, failed: 0, totalTokens: input + output, totalReported: requests, promptTokens: input, promptReported: requests, completionTokens: output, completionReported: requests, reasoningReported: requests } } : {},
});
const synthetic = {
  host: '127.0.0.1', port: 8095, ready: true, day: '2026-11-22',
  requests: 35, completed: 32, failed: 3, unreported: 12, partial: 0,
  promptTokens: 71496, promptReported: 35, completionTokens: 2718, completionReported: 35,
  totalTokens: 74214, totalReported: 35, reasoningTokens: 55, reasoningReported: 35,
  cachedTokens: 51700, cacheKnownPromptTokens: 71496, cacheReported: 26,
  costNanoUsd: deepseekCost + hy4Cost, costReported: 12,
  models, perModel,
  speeds: { 'deepseek-v4.1-flash-free': { average: 35.0, count: 9, window: 11 }, 'hy4-flash-free': { average: 66.8, count: 12, window: 17 } },
  ttfs: { 'deepseek-v4.1-flash-free': { average: 2180, count: 7, window: 11 }, 'hy4-flash-free': { average: 1640, count: 9, window: 17 } },
  events,
  history: {
    firstDay: '2026-11-17',
    days: {
      '2026-11-22': bucket(29, 71500, 51700, 2700, deepseekCost, 11),
      '2026-11-18': bucket(4, 900, 400, 30),
      '2026-11-17': bucket(6, 0, 0, 0),
    },
    all: { requests: 39, completed: 36, failed: 3, promptTokens: 72400, completionTokens: 2730, totalTokens: 75130, promptReported: 39, completionReported: 39, totalReported: 39, reasoningTokens: 55, reasoningReported: 39, reported: 39, partial: 0, unreported: 12, cachedTokens: 52100, cacheKnownPromptTokens: 72400, cacheReported: 30, costNanoUsd: deepseekCost + hy4Cost, costReported: 12, perModel },
  },
  transport: { cooldowns: {}, active: 0, waitingForTools: 0, cooldownMs: 0 },
  queue: { waiting: 0 },
  channels: { enabled: true, total: 256, limited: 3, used: 4, untried: 252, current: 3, online: true, rows: [] },
};

async function liveState() {
  const config = JSON.parse(fs.readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
  const response = await fetch(`http://${config.host}:${config.port}/admin/telemetry`, {
    headers: { authorization: 'Bearer ' + config.apiKey },
  });
  if (!response.ok) throw new Error('adapter answered HTTP ' + response.status);
  return { ...(await response.json()), localKey: config.apiKey };
}

const base = live ? await liveState() : synthetic;
/* --no-catalogue renders the state a broken CLI produces: config.json's
   declared models only, with the catalogue warning in the models title. */
const state = noCatalogue ? { ...base, catalog: { ok: false, reason: 'UNKNOWN', executable: 'C:\npm\opencode.exe' } } : base;
const { renderer, renderOnce, captureCharFrame, dispose } = await createTestRenderer({ width, height: 44 });
const dashboard = createDashboard(renderer, state, { copy: async () => 'written' });
await renderOnce();
if (page === 'history') dashboard.handle({ name: 'h' });
if (page === 'models') { dashboard.handle({ name: 'h' }); dashboard.handle({ name: 'm' }); }
if (page === 'logs') dashboard.handle({ name: 'l' });
if (page === 'channels') dashboard.handle({ name: 'c' });
await renderOnce();
console.log(captureCharFrame());
await dispose();
