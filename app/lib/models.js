'use strict';
/*
 * Model catalogue: what this OpenCode installation can actually serve.
 *
 * OpenCode is the source of truth for which model ids exist. This module reads
 * them with `opencode models`, keeps only free entries, and merges the
 * per-model facts the adapter declares in config.json (context window, tool
 * support, pinned thinking variant). Nothing is invented: a field OpenCode or
 * the config does not state stays null.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const PROVIDER = 'opencode';

/*
 * A file existing on disk is not proof that it is a runnable CLI: an npm
 * install whose postinstall was skipped leaves a tiny stub at
 * bin\opencode.exe, and Windows refuses to run it (Node reports the spawn
 * error as UNKNOWN). So every candidate is asked for its version, and only one
 * that answers is used.
 */
function probe(executable) {
  const run = () => spawnSync(executable, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  let result = run();
  if (result.error && result.error.code === 'ETIMEDOUT') result = run();
  if (result.error || result.status !== 0) return null;
  const version = String(result.stdout || '').trim().split(/\r?\n/).find(Boolean);
  return version || null;
}

function resolveExecutable(configured) {
  if (typeof configured === 'string' && configured.trim()) return { path: configured.trim(), version: null, source: 'config' };
  const candidates = [];
  if (process.env.APPDATA) candidates.push(path.join(process.env.APPDATA, 'npm', 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe'));
  if (process.env.LOCALAPPDATA) candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'opencode', 'opencode.exe'));
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    const version = probe(candidate);
    if (version) return { path: candidate, version, source: 'known' };
  }
  const found = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['opencode'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  const listed = (found.stdout || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean).filter(item => process.platform !== 'win32' || /\.exe$/i.test(item));
  for (const candidate of listed) {
    const version = probe(candidate);
    if (version) return { path: candidate, version, source: 'path' };
  }
  return { path: candidates.find(item => fs.existsSync(item)) || listed[0] || 'opencode', version: null, source: 'fallback' };
}

function readCatalog(executable) {
  const result = spawnSync(executable, ['models'], { encoding: 'utf8', windowsHide: true, timeout: 120000 });
  if (result.error || result.status !== 0) {
    return { ok: false, reason: result.error ? result.error.code || 'spawn_failed' : `exit ${result.status}`, models: [] };
  }
  const models = [];
  for (const line of (result.stdout || '').split(/\r?\n/)) {
    const value = line.trim();
    const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(value);
    if (match) models.push({ providerID: match[1], id: match[2] });
  }
  return { ok: true, reason: null, models };
}

function createCatalog(config, log = () => {}) {
  const resolved = resolveExecutable(config.executable);
  const executable = resolved.path;
  const declared = new Map((config.models || []).map(model => [model.id, model]));
  const providers = new Set(Array.isArray(config.providers) && config.providers.length ? config.providers : [PROVIDER]);
  const pattern = new RegExp(config.freeModelPattern || '^(?:.*-free|big-pickle)$');
  const ttl = Number.isSafeInteger(config.catalogRefreshMs) ? config.catalogRefreshMs : 600000;
  let cache = { at: 0, models: [], ok: false, reason: 'not read yet' };
  let inflight = null;

  const exposed = (providerID, id) => (providerID === PROVIDER ? id : `${providerID}/${id}`);

  function merge(openCodeModels) {
    const seen = new Set();
    const list = [];
    const add = (providerID, id, meta) => {
      const publicId = exposed(providerID, id);
      if (seen.has(publicId)) return;
      seen.add(publicId);
      list.push({
        id: publicId,
        modelID: id,
        providerID,
        name: meta?.name || publicId,
        context: Number.isSafeInteger(meta?.context) ? meta.context : null,
        output: Number.isSafeInteger(meta?.output) ? meta.output : null,
        vision: meta?.vision === true,
        tools: meta?.tools === true ? true : null,
        variant: typeof meta?.variant === 'string' && meta.variant ? meta.variant : null,
        variantCap: typeof meta?.variantCap === 'string' && meta.variantCap ? meta.variantCap : null,
        variants: Array.isArray(meta?.variants) && meta.variants.length ? meta.variants.filter(v => typeof v === 'string' && v) : null,
        free: providerID === PROVIDER && pattern.test(id),
      });
    };
    for (const [id, meta] of declared) {
      const providerID = meta.providerID || PROVIDER;
      if (openCodeModels.length && !openCodeModels.some(model => model.id === id && model.providerID === providerID)) continue;
      add(providerID, id, meta);
    }
    for (const model of openCodeModels) {
      if (!providers.has(model.providerID)) continue;
      if (model.providerID === PROVIDER) {
        if (config.autoModels === false || !pattern.test(model.id)) continue;
      }
      if (declared.has(model.id)) continue;
      add(model.providerID, model.id, null);
    }
    const declaredOrder = [...declared.keys()];
    list.sort((a, b) => {
      const ai = declaredOrder.indexOf(a.modelID);
      const bi = declaredOrder.indexOf(b.modelID);
      if (ai >= 0 && bi >= 0) return ai - bi;
      if (ai >= 0) return -1;
      if (bi >= 0) return 1;
      return a.id.localeCompare(b.id);
    });
    return list;
  }

  function refresh() {
    if (inflight) return inflight;
    inflight = new Promise(resolve => {
      const result = readCatalog(executable);
      const eligible = result.models.filter(model => model.id && providers.has(model.providerID));
      cache = {
        at: Date.now(),
        ok: result.ok,
        reason: result.reason,
        models: result.ok ? merge(eligible) : merge([]),
        discovered: result.models.length,
      };
      if (!result.ok) log(`model catalogue unavailable: ${result.reason}`);
      inflight = null;
      resolve(cache);
    });
    return inflight;
  }

  function current() {
    if (Date.now() - cache.at > ttl) void refresh();
    return cache;
  }

  function find(id) {
    return current().models.find(model => model.id === id) || null;
  }
  return { executable, executableVersion: resolved.version, executableSource: resolved.source, current, refresh, find, ttl };
}

/*
 * How a model's request is shaped.
 *
 * OpenCode's own free lane validates agent-shaped traffic, so a gated free
 * model keeps the built-in agent, its native tool list (denied at execution)
 * and the client's instructions appended to the official prompt. Any other
 * provider gets the client's prompt verbatim and no built-in tools.
 */
function promptPolicy(config, model) {
  const pattern = new RegExp(config.freeModelPattern || '^(?:.*-free|big-pickle)$');
  const gated = model.providerID === PROVIDER && pattern.test(model.modelID || model.id || '');
  const explicit = config.systemMode;
  return {
    systemMode: explicit === 'append' || explicit === 'replace' ? explicit : (gated ? 'append' : 'replace'),
    keepNative: typeof config.keepNative === 'boolean' ? config.keepNative : gated,
  };
}

module.exports = { createCatalog, readCatalog, resolveExecutable, promptPolicy, PROVIDER };
