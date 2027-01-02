'use strict';
const { StringDecoder } = require('node:string_decoder');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { requestCostNano } = require('./pricing');

/* Events kept for the LOGS page: every request and every failure, newest last. */
const EVENT_LIMIT = 100;
/* TPS and TTFT samples kept per model (their average is what the TUI shows). */
const SAMPLE_LIMIT = 100;

/*
 * Days are UTC days so every counter in the adapter (today page, channel
 * ledger) rolls over at the same moment: 00:00 UTC, 03:00 in Baghdad.
 */
function utcDay(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

/*
 * Counters saved per day. The three cache counters were added on 2026-11-22:
 * a file written before them loads with zeros instead of being treated as
 * corrupt, so an upgrade never throws away a day of usage.
 */
const cacheCounters = ['cachedTokens', 'cacheKnownPromptTokens', 'cacheReported'];
/* Estimated list-price cost, in integer nanodollars, and how many turns it covers. */
const costCounters = ['costNanoUsd', 'costReported'];
const counters = ['requests', 'completed', 'failed', 'promptTokens', 'completionTokens', 'totalTokens', 'reasoningTokens',
  'promptReported', 'completionReported', 'totalReported', 'reasoningReported', 'reported', 'partial', 'unreported', ...cacheCounters, ...costCounters];
const modelCounters = ['requests', 'completed', 'failed', 'promptTokens', 'completionTokens', 'totalTokens',
  'promptReported', 'completionReported', 'totalReported', 'unreported', ...cacheCounters, ...costCounters];
const optionalModelCounters = ['reasoningTokens', 'reasoningReported', 'reported', 'partial'];
const count = value => (Number.isSafeInteger(value) && value >= 0 ? value : null);
const validDay = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, date] = value.split('-').map(Number);
  const d = new Date(year, month - 1, date, 12);
  return d.getFullYear() === year && d.getMonth() === month - 1 && d.getDate() === date;
};
const validId = value => /^[a-zA-Z0-9_.-]{1,128}$/.test(value);

/* A counter that only exists in newer files: absent means zero, invalid still throws. */
function cacheCounter(value) {
  if (value === undefined) return 0;
  const n = count(value);
  if (n === null) throw Error('invalid cache counter');
  return n;
}

/* Nanodollars are integers; the same lenient rule applies to an older file. */
const costCounter = value => (value === undefined ? 0 : (numberOrThrow(value)));

function numberOrThrow(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw Error('invalid cost counter');
  return value;
}

function normalizeUsage(value) {
  if (!value || typeof value !== 'object') return null;
  const prompt = count(value.prompt_tokens ?? value.input_tokens);
  const completion = count(value.completion_tokens ?? value.output_tokens);
  const reportedTotal = count(value.total_tokens);
  const reasoning = count(value.completion_tokens_details?.reasoning_tokens ?? value.output_tokens_details?.reasoning_tokens);
  const cached = count(value.prompt_tokens_details?.cached_tokens ?? value.cached_tokens);
  const total = reportedTotal ?? (prompt !== null && completion !== null ? prompt + completion : null);
  return [prompt, completion, total, reasoning].some(x => x !== null) ? { prompt, completion, total, reasoning, cached } : null;
}

function effectiveSpeed(usage, elapsedMs) {
  if (!usage || !Number.isSafeInteger(usage.completion) || usage.completion <= 0 || !Number.isFinite(elapsedMs) || elapsedMs < 1) return null;
  const value = usage.completion * 1000 / elapsedMs;
  return Number.isFinite(value) && value > 0 ? value : null;
}

/*
 * Cache accounting: only providers that state the cached prompt share count
 * towards the hit rate, and the part of the prompt nobody accounted for is
 * reported as unknown rather than silently treated as a miss.
 */
function cacheInfo(bucket = {}) {
  const reported = bucket.cacheReported || 0;
  const known = bucket.cacheKnownPromptTokens || 0;
  const cached = bucket.cachedTokens || 0;
  const prompt = bucket.promptTokens || 0;
  return { reported, known, cached, uncached: Math.max(0, known - cached), unknown: Math.max(0, prompt - known) };
}

const eventTps = value => (Number.isFinite(value) && value > 0 && value <= 10000 ? value : null);
const eventTtft = value => (Number.isFinite(value) && value >= 0 && value <= 600000 ? value : null);

function isOutput(value) {
  if (typeof value?.type === 'string' && /^response\.(?:output_text|reasoning_text|reasoning_summary_text|function_call_arguments)\.delta$/.test(value.type)) return typeof value.delta === 'string' && value.delta.length > 0;
  return Array.isArray(value?.choices) && value.choices.some(c => {
    const d = c?.delta;
    if (!d || typeof d !== 'object') return false;
    return (typeof d.content === 'string' && d.content.length > 0)
      || (typeof d.reasoning_content === 'string' && d.reasoning_content.length > 0)
      || (typeof d.reasoning === 'string' && d.reasoning.length > 0)
      || (Array.isArray(d.reasoning_details) && d.reasoning_details.some(v => typeof v?.text === 'string' && v.text.length > 0))
      || (Array.isArray(d.tool_calls) && d.tool_calls.some(t => t?.function?.name || t?.function?.arguments))
      || !!d.function_call;
  });
}

class StreamUsageObserver {
  constructor() {
    this.decoder = new StringDecoder('utf8'); this.buffer = ''; this.usage = null; this.done = false; this.finishReason = null;
    this.error = false; this.overflow = false; this.firstOutputMs = null; this.lastOutputMs = null; this.outputEvents = 0;
  }
  push(chunk, now = performance.now()) {
    this.buffer += this.decoder.write(Buffer.from(chunk));
    if (this.buffer.length > 1024 * 1024) { this.buffer = ''; this.overflow = true; return; }
    let match;
    while ((match = /\r?\n\r?\n/.exec(this.buffer))) {
      const frame = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      if (data === '[DONE]') { this.done = true; continue; }
      if (!data) continue;
      try {
        const value = JSON.parse(data);
        if (value.error || value.type === 'response.failed' || value.type === 'response.incomplete' || value.type === 'error') this.error = true;
        const usage = normalizeUsage(value.usage ?? value.response?.usage);
        if (usage) this.usage = usage;
        if (isOutput(value)) {
          if (this.firstOutputMs === null) this.firstOutputMs = now;
          this.lastOutputMs = now;
          this.outputEvents++;
        }
        const reason = value.choices?.[0]?.finish_reason || (value.type === 'response.completed' ? 'completed' : value.type === 'response.incomplete' ? 'incomplete' : null);
        if (reason) this.finishReason = reason;
      } catch {}
    }
  }
  speed(usage, elapsedMs = null) {
    const ms = this.lastOutputMs - this.firstOutputMs;
    if (!this.overflow && this.outputEvents >= 2 && this.firstOutputMs !== null && Number.isFinite(ms) && ms >= 100) {
      const speed = effectiveSpeed(usage, ms);
      if (speed !== null) return speed;
    }
    return effectiveSpeed(usage, elapsedMs);
  }
}

function cleanModel(m) {
  if (!m || typeof m !== 'object' || Array.isArray(m)) throw Error('invalid model usage');
  const row = {};
  for (const k of modelCounters) {
    if (cacheCounters.includes(k) || costCounters.includes(k)) { row[k] = cacheCounter(m[k]); continue; }
    if (count(m[k]) === null) throw Error('invalid model counter');
    row[k] = m[k];
  }
  for (const k of optionalModelCounters) {
    /* Same leniency as the bucket counters: null (unknown) loads as 0. */
    if (m[k] === null) { row[k] = 0; continue; }
    if (m[k] !== undefined && count(m[k]) === null) throw Error('invalid model counter');
    row[k] = m[k] ?? 0;
  }
  if (row.cachedTokens > row.cacheKnownPromptTokens || row.cacheKnownPromptTokens > row.promptTokens) throw Error('invalid cache counters');
  if (row.costReported > row.requests || (!row.costReported && row.costNanoUsd)) throw Error('invalid cost counters');
  row.lastMs = count(m.lastMs);
  row.lastAt = count(m.lastAt);
  row.lastOk = typeof m.lastOk === 'boolean' ? m.lastOk : null;
  row.lastStatus = typeof m.lastStatus === 'number' || typeof m.lastStatus === 'string' ? m.lastStatus : null;
  return row;
}

function cleanBucket(bucket) {
  if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket) || !bucket.perModel || typeof bucket.perModel !== 'object' || Array.isArray(bucket.perModel)) throw Error('invalid usage bucket');
  const clean = { perModel: Object.create(null) };
  for (const k of counters) {
    if (cacheCounters.includes(k) || costCounters.includes(k)) { clean[k] = cacheCounter(bucket[k]); continue; }
    /* A counter a writer once stored as null (unknown reasoning) loads as 0
     * instead of discarding the whole day; other invalid values still throw. */
    if (bucket[k] === null) { clean[k] = 0; continue; }
    if (count(bucket[k]) === null) throw Error('invalid usage counter');
    clean[k] = bucket[k];
  }
  for (const [id, row] of Object.entries(bucket.perModel)) {
    if (!validId(id)) throw Error('invalid model id');
    clean.perModel[id] = cleanModel(row);
  }
  if (clean.cachedTokens > clean.cacheKnownPromptTokens || clean.cacheKnownPromptTokens > clean.promptTokens) throw Error('invalid cache counters');
  if (clean.costReported > clean.requests || (!clean.costReported && clean.costNanoUsd)) throw Error('invalid cost counters');
  return clean;
}

function emptyModel() {
  return {
    requests: 0, completed: 0, failed: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0,
    promptReported: 0, completionReported: 0, totalReported: 0, unreported: 0,
    reasoningTokens: 0, reasoningReported: 0, reported: 0, partial: 0,
    cachedTokens: 0, cacheKnownPromptTokens: 0, cacheReported: 0,
    costNanoUsd: 0, costReported: 0,
    lastMs: null, lastAt: null, lastOk: null, lastStatus: null,
  };
}

class Telemetry {
  constructor(file = null) {
    this.startedAt = Date.now(); this.file = file; this.day = utcDay(); this.persistenceError = null; this.persistenceBlocked = false;
    this.active = new Map(); this.perModel = new Map(); this.archive = Object.create(null);
    this.speedSamples = Object.create(null); this.ttfsSamples = Object.create(null); this.speedEpoch = 0; this.events = [];
    for (const k of counters) this[k] = 0;
    if (file && fs.existsSync(file)) try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!saved || !validDay(saved.day) || saved.day > this.day) throw Error('invalid usage file');
      const bucket = cleanBucket(saved);
      if (saved.archive !== undefined) {
        if (!saved.archive || typeof saved.archive !== 'object' || Array.isArray(saved.archive)) throw Error('invalid history');
        for (const [date, value] of Object.entries(saved.archive)) {
          if (!validDay(date) || date >= saved.day) throw Error('invalid history date');
          this.archive[date] = cleanBucket(value);
        }
      }
      for (const [key, target, positive] of [['speedSamples', this.speedSamples, true], ['ttfsSamples', this.ttfsSamples, false]]) {
        if (saved[key] === undefined) continue;
        const source = saved[key];
        if (!source || typeof source !== 'object' || Array.isArray(source)) throw Error('invalid samples');
        for (const [id, values] of Object.entries(source)) {
          if (!validId(id) || !Array.isArray(values) || values.length > SAMPLE_LIMIT) throw Error('invalid samples');
          if (values.some(v => v !== null && (typeof v !== 'number' || !Number.isFinite(v) || (positive ? v <= 0 : v < 0)))) throw Error('invalid samples');
          target[id] = values.slice();
        }
      }
      if (saved.recentEvents !== undefined) {
        if (!Array.isArray(saved.recentEvents) || saved.recentEvents.length > EVENT_LIMIT) throw Error('invalid events');
        this.events = saved.recentEvents.map(e => {
          if (!e || count(e.at) === null || typeof e.text !== 'string' || e.text.length > 400 || !['info', 'error'].includes(e.level)
            || (e.totalTokens !== null && count(e.totalTokens) === null)) throw Error('invalid event');
          return {
            at: e.at, text: e.text, level: e.level, totalTokens: e.totalTokens,
            tps: e.level === 'info' ? eventTps(e.tps) : null,
            ttftMs: e.level === 'info' ? eventTtft(e.ttftMs) : null,
            costNanoUsd: e.level === 'info' && Number.isSafeInteger(e.costNanoUsd) && e.costNanoUsd >= 0 ? e.costNanoUsd : null,
          };
        });
      }
      if (saved.day === this.day) this.restore(bucket);
      else this.archive[saved.day] = bucket;
    } catch {
      for (const k of counters) this[k] = 0;
      this.perModel.clear(); this.archive = Object.create(null);
      this.speedSamples = Object.create(null); this.ttfsSamples = Object.create(null);
      this.events = []; this.persistenceBlocked = true; this.persistenceError = 'Saved usage is unreadable; file preserved';
    }
  }
  restore(bucket) {
    for (const k of counters) this[k] = bucket[k];
    this.perModel = new Map(Object.entries(bucket.perModel).map(([id, m]) => [id, { ...m }]));
  }
  bucket() {
    const value = { perModel: Object.fromEntries([...this.perModel].map(([id, row]) => [id, { ...row }])) };
    for (const k of counters) value[k] = this[k];
    return value;
  }
  rollover() {
    const today = utcDay();
    if (today < this.day) { this.persistenceBlocked = true; this.persistenceError = 'System date moved backward; saved usage preserved'; return; }
    if (today !== this.day) {
      this.archive[this.day] = this.bucket();
      this.day = today;
      for (const k of counters) this[k] = 0;
      this.perModel.clear();
      this.save();
    }
  }
  save() {
    if (!this.file || this.persistenceBlocked) return;
    const doc = {
      day: this.day, ...this.bucket(), archive: this.archive,
      speedSamples: this.speedSamples, ttfsSamples: this.ttfsSamples, recentEvents: this.events.slice(-EVENT_LIMIT),
    };
    let tmp;
    try {
      tmp = `${this.file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(doc), { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, this.file);
      this.persistenceError = null;
    } catch {
      this.persistenceError = 'Unable to save usage';
      if (tmp) try { fs.unlinkSync(tmp); } catch {}
    }
  }
  log(text, level = 'info', totalTokens = null, tps = null, ttftMs = null, costNanoUsd = null) {
    this.events.push({
      at: Date.now(), text, level, totalTokens,
      tps: level === 'info' ? eventTps(tps) : null,
      ttftMs: level === 'info' ? eventTtft(ttftMs) : null,
      costNanoUsd: level === 'info' && Number.isSafeInteger(costNanoUsd) && costNanoUsd >= 0 ? costNanoUsd : null,
    });
    if (this.events.length > EVENT_LIMIT) this.events.shift();
  }
  resetSpeeds() {
    if (this.persistenceBlocked) throw new Error('Saved usage is unavailable; TPS and TTFT were not reset.');
    const previous = { speedSamples: this.speedSamples, ttfsSamples: this.ttfsSamples, speedEpoch: this.speedEpoch, events: this.events.slice() };
    this.speedSamples = Object.create(null);
    this.ttfsSamples = Object.create(null);
    this.speedEpoch++;
    this.log('TPS and TTFT measurements reset');
    this.save();
    if (this.file && this.persistenceError) {
      this.speedSamples = previous.speedSamples;
      this.ttfsSamples = previous.ttfsSamples;
      this.speedEpoch = previous.speedEpoch;
      this.events = previous.events;
      throw new Error('Could not save the TPS and TTFT reset.');
    }
  }
  begin(id, model, stream) {
    this.rollover();
    this.requests++;
    const m = this.perModel.get(model) || emptyModel();
    m.requests++;
    this.perModel.set(model, m);
    const item = { id, model, stream, day: this.day, startedAt: Date.now(), speedEpoch: this.speedEpoch, phase: 'queued', chunks: 0, bytes: 0, status: null };
    this.active.set(id, item);
    this.log(`${model} · queued`);
    this.save();
    return item;
  }
  finish(item, ok, status, usage, reason, speed = null, extra = null) {
    if (!item || !this.active.has(item.id)) return;
    this.rollover();
    this.active.delete(item.id);
    if (item.day !== this.day) {
      const old = this.archive[item.day];
      if (old?.requests > 0) old.requests--;
      if (old?.perModel?.[item.model]?.requests > 0) old.perModel[item.model].requests--;
      this.requests++;
      if (!this.perModel.has(item.model)) this.perModel.set(item.model, emptyModel());
      this.perModel.get(item.model).requests++;
    }
    const ms = Date.now() - item.startedAt;
    const m = this.perModel.get(item.model);
    if (ok) { this.completed++; m.completed++; } else { this.failed++; m.failed++; }
    m.lastMs = ms; m.lastAt = Date.now(); m.lastOk = ok; m.lastStatus = status || reason || null;
    if (usage) {
      this.reported++; m.reported++;
      if (usage.prompt === null || usage.completion === null || usage.total === null) { this.partial++; m.partial++; }
      if (usage.prompt !== null) { this.promptTokens += usage.prompt; this.promptReported++; m.promptTokens += usage.prompt; m.promptReported++; }
      if (Number.isSafeInteger(usage.cached) && usage.cached >= 0 && usage.prompt !== null && usage.cached <= usage.prompt) {
        this.cachedTokens += usage.cached; m.cachedTokens += usage.cached;
        this.cacheKnownPromptTokens += usage.prompt; m.cacheKnownPromptTokens += usage.prompt;
        this.cacheReported++; m.cacheReported++;
      }
      if (usage.completion !== null) { this.completionTokens += usage.completion; this.completionReported++; m.completionTokens += usage.completion; m.completionReported++; }
      if (usage.total !== null) { this.totalTokens += usage.total; this.totalReported++; m.totalTokens += usage.total; m.totalReported++; }
      if (usage.reasoning !== null) {
        this.reasoningTokens += usage.reasoning; this.reasoningReported++;
        /* Defensive: a model row loaded from an older file may carry no/invalid reasoning
         * baseline; never let it become null/NaN in the saved file. */
        m.reasoningTokens = (Number.isSafeInteger(m.reasoningTokens) && m.reasoningTokens >= 0 ? m.reasoningTokens : 0) + usage.reasoning;
        m.reasoningReported = (Number.isSafeInteger(m.reasoningReported) && m.reasoningReported >= 0 ? m.reasoningReported : 0) + 1;
      }
    } else {
      this.unreported++; m.unreported++;
    }
    /*
     * Reference list price of the model family, not a bill: the free lane
     * charges nothing. A model with no verified rate stays unpriced and the
     * dashboard shows N/A instead of inventing a number.
     */
    const cost = usage ? requestCostNano(item.model, usage, item.startedAt) : null;
    if (cost !== null && Number.isSafeInteger(this.costNanoUsd + cost) && Number.isSafeInteger(m.costNanoUsd + cost)) {
      this.costNanoUsd += cost;
      m.costNanoUsd += cost;
      this.costReported++;
      m.costReported++;
    }
    const ttftMs = Number.isFinite(extra?.ttftMs) && extra.ttftMs >= 0 ? extra.ttftMs : null;
    if (item.speedEpoch === this.speedEpoch) {
      const samples = this.speedSamples[item.model] || (this.speedSamples[item.model] = []);
      samples.push(ok && typeof speed === 'number' && Number.isFinite(speed) && speed > 0 ? speed : null);
      if (samples.length > SAMPLE_LIMIT) samples.splice(0, samples.length - SAMPLE_LIMIT);
      const ttfts = this.ttfsSamples[item.model] || (this.ttfsSamples[item.model] = []);
      ttfts.push(ok && ttftMs !== null ? ttftMs : null);
      if (ttfts.length > SAMPLE_LIMIT) ttfts.splice(0, ttfts.length - SAMPLE_LIMIT);
    }
    const finish = typeof extra?.finish === 'string' && extra.finish ? ' · finish=' + extra.finish : '';
    this.log(`${item.model} · ${ok ? 'completed' : 'failed'}${status ? ` · HTTP ${status}` : ''} · ${Math.round(ms)}ms${reason ? ` · ${reason}` : ''}${finish}`,
      ok ? 'info' : 'error', ok && usage ? usage.total : null, ok ? speed : null, ok ? ttftMs : null, ok ? cost : null);
    this.save();
  }
  snapshot() {
    this.rollover();
    const daily = { ...this.archive, [this.day]: this.bucket() };
    const dates = Object.keys(daily).sort();
    const all = { perModel: Object.create(null) };
    for (const k of counters) all[k] = 0;
    for (const date of dates) {
      const bucket = daily[date];
      for (const k of counters) all[k] += bucket[k] || 0;
      for (const [id, row] of Object.entries(bucket.perModel)) {
        const total = all.perModel[id] || (all.perModel[id] = emptyModel());
        for (const k of [...modelCounters, ...optionalModelCounters]) total[k] += row[k] || 0;
      }
    }
    const summarize = source => {
      const out = Object.create(null);
      for (const [id, samples] of Object.entries(source)) {
        const measured = samples.filter(v => v !== null);
        if (measured.length) out[id] = { average: measured.reduce((a, b) => a + b, 0) / measured.length, count: measured.length, window: samples.length };
      }
      return out;
    };
    const speeds = summarize(this.speedSamples);
    const ttfs = summarize(this.ttfsSamples);
    const lastPerformance = Object.create(null);
    for (const id of new Set([...Object.keys(this.speedSamples), ...Object.keys(this.ttfsSamples)])) {
      lastPerformance[id] = { tps: this.speedSamples[id]?.at(-1) ?? null, ttftMs: this.ttfsSamples[id]?.at(-1) ?? null };
    }
    return {
      day: this.day, persistenceError: this.persistenceError, startedAt: this.startedAt,
      requests: this.requests, completed: this.completed, failed: this.failed,
      promptTokens: this.promptTokens, completionTokens: this.completionTokens, totalTokens: this.totalTokens, reasoningTokens: this.reasoningTokens,
      cachedTokens: this.cachedTokens, cacheKnownPromptTokens: this.cacheKnownPromptTokens, cacheReported: this.cacheReported,
      costNanoUsd: this.costNanoUsd, costReported: this.costReported,
      promptReported: this.promptReported, completionReported: this.completionReported, totalReported: this.totalReported, reasoningReported: this.reasoningReported,
      reported: this.reported, partial: this.partial, unreported: this.unreported,
      active: [...this.active.values()].map(x => ({ ...x })),
      perModel: Object.fromEntries(this.perModel),
      events: this.events.slice(-EVENT_LIMIT),
      history: { firstDay: dates[0] || this.day, days: daily, all },
      speeds, ttfs, lastPerformance,
    };
  }
}

module.exports = { Telemetry, StreamUsageObserver, normalizeUsage, effectiveSpeed, cacheInfo, EVENT_LIMIT, createTelemetry: file => new Telemetry(file) };
