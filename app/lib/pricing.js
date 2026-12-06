'use strict';
/*
 * Reference pricing for the EST. USD column.
 *
 * This is not a bill. The OpenCode free lane charges nothing; the number is an
 * estimate of what the same tokens would cost at the model family's published
 * list price. `reference-pricing.json` carries the rates, their sources and
 * the date they were read; a model with no verified rate is reported as N/A
 * instead of being guessed.
 *
 * Rates are [uncached input, cached input, output] in USD per 1M tokens.
 */
const catalog = require('./reference-pricing.json');
const valid = n => Number.isSafeInteger(n) && n >= 0;

/* Adapter model id -> reference model id, so a free alias uses its family rate. */
function referenceId(id) {
  const alias = catalog.aliases?.[id];
  return typeof alias === 'string' ? alias : id;
}

function cacheInfo(row = {}) {
  const prompt = valid(row.promptTokens) ? row.promptTokens : 0;
  const known = Math.min(prompt, valid(row.cacheKnownPromptTokens) ? row.cacheKnownPromptTokens : 0);
  const cached = Math.min(known, valid(row.cachedTokens) ? row.cachedTokens : 0);
  return { prompt, known, cached, uncached: known - cached, unknown: prompt - known, reported: row.cacheReported || 0, coverage: prompt ? known / prompt : null };
}

function requestRates(id, prompt, at, rates = catalog.models) {
  const key = referenceId(id);
  let entry = Object.hasOwn(rates, key) ? rates[key] : null;
  if (!valid(prompt) || !valid(at)) return null;
  const d = new Date(at);
  if (!Number.isFinite(d.getTime()) || !entry) return null;
  const date = d.toISOString().slice(0, 10);
  if (entry.validFrom && date < entry.validFrom) entry = entry.previous && (!entry.previous.validThrough || date <= entry.previous.validThrough) ? entry.previous : null;
  if (!entry || entry.validThrough && date > entry.validThrough) return null;
  const r = entry.rates;
  if (!Array.isArray(r) || !r.length || !r.every(a => Array.isArray(a) && a.length === 3 && a.every(n => Number.isFinite(n) && n >= 0))) return null;
  if (r.length === 1) return r[0];
  const tier = entry.tier;
  if (r.length !== 2) return null;
  if (tier?.type === 'input' && valid(tier.threshold)) return r[Number(prompt > tier.threshold)];
  if (tier?.type === 'deepseek-time') {
    const h = d.getUTCHours(), day = d.getUTCDay();
    if (day === 0 || day === 6 || !((h >= 1 && h < 4) || (h >= 6 && h < 10))) return r[0];
    const beijing = new Date(at + 8 * 3600000).toISOString().slice(0, 10);
    const year = beijing.slice(0, 4), holidays = tier.calendars?.[year] || (Number(year) === tier.calendarYear ? tier.holidays : null);
    if (!Array.isArray(holidays)) return null;
    return r[holidays.some(([a, b]) => beijing >= a && beijing <= b) ? 0 : 1];
  }
  return null;
}

/* Integer nanodollars: one rounding per response, not per token. */
function requestCostNano(id, usage, at, rates = catalog.models) {
  if (!usage || !valid(usage.prompt) || !valid(usage.completion)) return null;
  const r = requestRates(id, usage.prompt, at, rates);
  if (!r) return null;
  const [i, k, o] = r;
  const cached = valid(usage.cached) && usage.cached <= usage.prompt ? usage.cached : null;
  if (cached === null && usage.prompt !== 0 && i !== k) return null;
  const hit = cached ?? 0;
  const n = Math.round(((usage.prompt - hit) * i + hit * k + usage.completion * o) * 1000);
  return valid(n) ? n : null;
}

function estimateNano(n) {
  const amount = valid(n) ? n / 1e9 : 0;
  return { min: amount, max: amount, priced: 1, unpriced: 0, partial: false, empty: false };
}

function estimateModel(id, row) {
  if (!row || !row.requests) return { min: 0, max: 0, priced: 0, unpriced: 0, partial: false, empty: true };
  const known = valid(row.costReported) ? Math.min(row.costReported, row.requests) : 0;
  const estimate = estimateNano(row.costNanoUsd);
  return { ...estimate, priced: known > 0 ? 1 : 0, unpriced: known < row.requests ? 1 : 0, partial: known < row.requests };
}

function estimateBucket(bucket = {}) {
  if (!bucket.requests) return { min: 0, max: 0, priced: 1, unpriced: 0, partial: false, empty: false };
  const result = { min: 0, max: 0, priced: 0, unpriced: 0, partial: false, empty: false };
  for (const [id, row] of Object.entries(bucket.perModel || {})) {
    const m = estimateModel(id, row);
    result.min += m.min;
    result.max += m.max;
    result.priced += m.priced;
    result.unpriced += m.unpriced;
    result.partial ||= m.partial;
  }
  if (!Object.keys(bucket.perModel || {}).length) { result.partial = true; result.unpriced = 1; }
  return result;
}

function dollars(n) {
  if (n === 0) return '0.00';
  if (n < 0.0001) return n.toFixed(9).replace(/0+$/, '');
  if (n < 0.01) return n.toFixed(6);
  return n.toFixed(2);
}

function formatCost(cost) {
  if (cost.empty) return '\u2014';
  if (!cost.priced) return 'N/A';
  return '$' + dollars(cost.min) + (cost.partial || cost.unpriced ? '*' : '');
}

function formatCache(row, format) {
  const c = cacheInfo(row);
  return c.reported ? format(c.cached) + (c.unknown ? '*' : '') : row?.requests === 0 ? '0' : '\u2014';
}

module.exports = { catalog, referenceId, cacheInfo, requestRates, requestCostNano, estimateNano, estimateModel, estimateBucket, formatCost, formatCache };
