'use strict';
/*
 * Where the OpenCode child runs.
 *
 * The child must never run inside this workspace: OpenCode resolves its project
 * directory (AGENTS.md, .opencode config, MCP servers) from the directory it
 * starts in, and a client request must not inherit this workspace's rules or
 * tools. The editable copy of the runtime stays in the repository; it is seeded
 * into a private directory outside the workspace before use.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function resolveRuntimeDir(root, configured) {
  if (configured && configured !== 'runtime') return path.resolve(root, configured);
  if (process.env.OPENCODE_ADAPTER_RUNTIME) return path.resolve(process.env.OPENCODE_ADAPTER_RUNTIME);
  const base = process.env.LOCALAPPDATA || process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'opencode-adapter', 'runtime');
}

const FILES = ['opencode.jsonc', path.join('.opencode', 'plugins', 'client-tools.js'), path.join('.opencode', 'vision-seed.png')];

function seedRuntime(source, target) {
  if (path.resolve(source) === path.resolve(target)) return target;
  fs.mkdirSync(path.join(target, '.opencode', 'plugins'), { recursive: true });
  for (const relative of FILES) {
    const from = path.join(source, relative);
    const to = path.join(target, relative);
    const next = fs.statSync(from);
    const current = fs.existsSync(to) ? fs.statSync(to) : null;
    if (!current || current.size !== next.size || current.mtimeMs < next.mtimeMs) fs.copyFileSync(from, to);
  }
  return target;
}

module.exports = { resolveRuntimeDir, seedRuntime };
