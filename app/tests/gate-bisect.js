'use strict';
/*
 * Bisect the free-lane gate: which request modification makes OpenCode's free
 * models answer with FreeUsageLimitError?
 *
 * Each case runs a real `opencode run --standalone` in its own directory with
 * only one difference from the baseline. A case that prints OK passed the gate.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const exe = path.join(process.env.APPDATA, 'npm', 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe');
const model = process.env.CHECK_MODEL || 'opencode/hy4-flash-free';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-gate-'));

const AGENT = {
  $schema: 'https://opencode.ai/config.json',
  agents: {
    'oc-api': {
      description: 'Private reasoning core.',
      mode: 'primary',
      hidden: true,
      steps: 200,
      system: "You are the model behind a local API. Follow the client's instructions and use only the tools it supplied.",
    },
  },
};

const PLUGIN_SYSTEM_APPEND = `
import { Plugin } from '@opencode/plugin';
export default Plugin.define({
  id: 'gate-system-append',
  async setup(ctx) {
    await ctx.session.hook('context', event => {
      if (Array.isArray(event.system)) event.system.push({ type: 'text', text: 'The API client supplied these instructions: be concise.' });
    });
  },
});
`;

const PLUGIN_CODEMODE = `
import { Plugin } from '@opencode/plugin';
export default Plugin.define({
  id: 'gate-codemode',
  async setup(ctx) {
    await ctx.tool.transform(editor => {
      for (const info of editor.list()) editor.update(info.id, tool => { tool.options = { ...(tool.options || {}), codemode: false }; });
    });
  },
});
`;

const PLUGIN_REMOVE_TOOLS = `
import { Plugin } from '@opencode/plugin';
export default Plugin.define({
  id: 'gate-remove-tools',
  async setup(ctx) {
    await ctx.session.hook('context', event => {
      for (const name of Object.keys(event.tools)) if (name !== 'read') delete event.tools[name];
    });
  },
});
`;

const PLUGIN_MESSAGES = `
import { Plugin } from '@opencode/plugin';
export default Plugin.define({
  id: 'gate-messages',
  async setup(ctx) {
    await ctx.session.hook('context', event => {
      event.messages = [{ role: 'user', content: [{ type: 'text', text: 'Reply with exactly: OK' }] }];
    });
  },
});
`;

const cases = [
  { name: 'A baseline (no config, no plugin, no env)', config: false, plugin: null, perm: null },
  { name: 'B custom agent + custom system', config: true, plugin: null, perm: null },
  { name: "C B + OPENCODE_PERMISSION {'*':'deny'}", config: true, plugin: null, perm: { '*': 'deny', read: 'allow' } },
  { name: 'D B + plugin appends system text', config: true, plugin: PLUGIN_SYSTEM_APPEND, perm: null },
  { name: 'E B + plugin sets codemode:false everywhere', config: true, plugin: PLUGIN_CODEMODE, perm: null },
  { name: 'F B + plugin removes all tools but read', config: true, plugin: PLUGIN_REMOVE_TOOLS, perm: null },
  { name: 'G B + plugin replaces messages', config: true, plugin: PLUGIN_MESSAGES, perm: null },
];

function prepare(id, item) {
  const dir = path.join(root, id);
  fs.mkdirSync(path.join(dir, '.opencode', 'plugins'), { recursive: true });
  if (item.config) fs.writeFileSync(path.join(dir, 'opencode.jsonc'), JSON.stringify(AGENT, null, 2));
  if (item.plugin) fs.writeFileSync(path.join(dir, '.opencode', 'plugins', 'gate.js'), item.plugin);
  return dir;
}

function run(dir, item) {
  return new Promise(resolve => {
    const env = { ...process.env, NO_COLOR: '1' };
    if (item.perm) env.OPENCODE_PERMISSION = JSON.stringify(item.perm);
    const args = ['run', '--standalone', '--archived', '--format', 'json', '--model', model];
    if (item.config) args.push('--agent', 'oc-api');
    args.push('Reply with exactly: OK');
    const child = spawn(exe, args, { cwd: dir, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill(); resolve({ verdict: 'timeout', detail: '' }); }, 120000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('exit', code => {
      clearTimeout(timer);
      if (/FreeUsageLimitError|free-limit/i.test(out)) return resolve({ verdict: 'GATE', detail: 'FreeUsageLimitError' });
      const text = [...out.matchAll(/"type":"text"[^\n]*?"text":"([^"]*)"/g)].map(match => match[1]).join(' ');
      if (/OK/i.test(text)) return resolve({ verdict: 'PASS', detail: text.slice(0, 60) });
      resolve({ verdict: 'OTHER', detail: `exit=${code} out=${out.slice(0, 160)} err=${err.slice(-160)}` });
    });
  });
}

async function main() {
  console.log(`model ${model}`);
  const orderIndex = process.argv.indexOf('--order');
  const requested = orderIndex > 0 ? process.argv[orderIndex + 1].split(',').map(value => value.trim().toUpperCase()) : null;
  const gapIndex = process.argv.indexOf('--gap');
  const gap = gapIndex > 0 ? Number(process.argv[gapIndex + 1]) || 0 : 3000;
  const plan = requested
    ? requested.map(letter => {
      const item = cases[letter.charCodeAt(0) - 65];
      if (!item) throw new Error('unknown case ' + letter);
      return item;
    })
    : cases;
  for (const [index, item] of plan.entries()) {
    const dir = prepare(String(index + 1).padStart(2, '0') + '-' + item.name.split(' ')[0], item);
    const result = await run(dir, item);
    console.log(`${result.verdict.padEnd(7)} ${item.name}  ${result.detail || ''}`);
    if (index < plan.length - 1 && gap > 0) await new Promise(resolve => setTimeout(resolve, gap));
  }
  console.log(`workdir ${root}`);
}

main();
