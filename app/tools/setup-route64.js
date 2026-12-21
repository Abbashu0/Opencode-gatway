'use strict';
/*
 * Route64 onboarding: turn an owner's own WireGuard tunnel configuration into
 * the private files the channel manager needs.
 *
 *   node tools/setup-route64.js <wireguard.conf>   configure and verify
 *   node tools/setup-route64.js --check            validate what is installed
 *   node tools/setup-route64.js --disable          stop using channels
 *
 * The owner's configuration contains their private key. This tool never prints
 * it; the key is copied into data/route64/template.conf, which is git-ignored.
 *
 * Channels are 256 IPv6 source addresses built from the /56 the tunnel gives
 * us. lib/channels.js makes each channel by replacing the low byte of the
 * fourth hextet and keeping the rest of the address (`::2`), so the template
 * must be a /56 in exactly that shape.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { samePrefix56 } = require('../lib/ipv6-prefix');

/*
 * Async on purpose: the channel bridge is an in-process HTTP server, so a
 * synchronous child would block the very event loop that has to answer the
 * CONNECT while curl waits.
 */
const curl = (args) => new Promise((resolve, reject) => {
  execFile('curl', args, { encoding: 'utf8', timeout: 25000 }, (error, stdout, stderr) => {
    if (error) reject(Object.assign(error, { stderr }));
    else resolve(stdout);
  });
});

const root = path.resolve(__dirname, '..');
const dataDir = process.env.OPENCODE_ADAPTER_DATA || path.join(root, 'data');
const dir = process.env.OPENCODE_CHANNELS_DIR || path.join(dataDir, 'route64');
const templateFile = path.join(dir, 'template.conf');
const ledgerFile = path.join(dir, 'channels.json');
const binaryName = process.platform === 'win32' ? 'wireproxy.exe' : 'wireproxy';
const workerBinary = path.join(dir, binaryName);
// The multi-lane build (1.1.3+lanes.1) ships per platform; see wireproxy-lanes/README.md.
const bundledName = process.platform === 'win32' ? 'wireproxy.exe' : 'wireproxy-lanes-darwin-' + (process.arch === 'arm64' ? 'arm64' : 'amd64');
const bundledBinary = process.env.OPENCODE_WIREPROXY || path.join(__dirname, bundledName);
const settingsFile = path.join(dataDir, 'settings.json');
const BIND = '127.0.0.1:51005';

const args = process.argv.slice(2);
const flag = name => args.includes(name);
const check = flag('--check');
const disable = flag('--disable');
const force = flag('--force');
/*
 * The wrapper changes into app/, so a relative path the owner typed would
 * otherwise resolve against app/. --base carries the caller's directory.
 */
const baseAt = args.indexOf('--base');
const baseDir = baseAt >= 0 && args[baseAt + 1] ? path.resolve(args[baseAt + 1]) : process.cwd();
const input = args.find((value, index) => !value.startsWith('-') && (baseAt < 0 || index !== baseAt + 1));

const fail = (message) => { console.error('ERROR: ' + message); process.exitCode = 1; };
const say = message => console.log(message);

function sections(text) {
  const out = {};
  let current = null;
  for (const raw of String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const head = /^\[([^\]]+)\]$/.exec(line);
    if (head) { current = head[1].toLowerCase(); out[current] = out[current] || {}; continue; }
    if (!current) continue;
    const pair = /^([A-Za-z][A-Za-z0-9]*)\s*=\s*(.*)$/.exec(line);
    if (!pair) continue;
    // Keep the first value of a repeated key, except AllowedIPs which accumulates.
    if (pair[1] === 'AllowedIPs' && out[current][pair[1]]) out[current][pair[1]] += ',' + pair[2];
    else if (out[current][pair[1]] === undefined) out[current][pair[1]] = pair[2];
  }
  return out;
}

/* Same rules lib/channels.js applies, with messages a person can act on. */
function addressShape(address) {
  const value = String(address || '').trim();
  if (!/^\s*[0-9a-f:]+\/56\s*$/i.test(value)) {
    if (/\/64$/i.test(value)) {
      return { error: 'the tunnel Address is a /64; Route64 also gives a routed /56 and the interface address must come from it (for example <routed-prefix>::2/56), got: ' + value };
    }
    return { error: 'the tunnel Address must be an IPv6 address with a /56 suffix, got: ' + (value || 'nothing') };
  }
  const raw = value.split('/')[0].split(':');
  if (raw.length < 4 || !raw.slice(0, 4).every(part => /^[a-f0-9]{1,4}$/i.test(part))) {
    return { error: 'the tunnel Address is not a full IPv6 address: ' + value };
  }
  /*
   * Write the first four hextets the way an echo service prints them
   * (lower-case, no leading zeros), so the traffic check below compares the
   * same text it receives even when the owner's file used upper case or
   * padding.
   */
  const parts = raw.map((part, index) => index < 4 ? parseInt(part, 16).toString(16) : part);
  /*
   * Channels replace the low byte of the fourth hextet, so only that hextet's
   * high byte identifies the /56; its low byte can be anything and channel 1
   * becomes ...XX01 inside the same prefix.
   */
  return { address: parts.join(':') + '/56', parts };
}

const KEY = /^[A-Za-z0-9+/]{42}[A-Za-z0-9+/=]{2}$/;

function readOwnerConfig(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) { throw new Error('cannot read ' + file + ': ' + error.code); }
  const parsed = sections(text);
  const iface = parsed.interface;
  const peer = parsed.peer;
  if (!iface) throw new Error('the file has no [Interface] section; download the WireGuard configuration for your Route64 tunnel');
  if (!peer) throw new Error('the file has no [Peer] section; download the WireGuard configuration for your Route64 tunnel');
  if (!iface.Address) throw new Error('the file has no Address line');
  const shape = addressShape(iface.Address);
  if (shape.error) throw new Error(shape.error);
  if (!KEY.test(String(iface.PrivateKey || '').trim())) throw new Error('the file has no valid PrivateKey');
  if (!KEY.test(String(peer.PublicKey || '').trim())) throw new Error('the file has no valid Peer PublicKey');
  if (!/^[^\s:]+:\d+$/.test(String(peer.Endpoint || '').trim())) throw new Error('the Peer Endpoint must be host:port');
  return { iface, peer, address: shape.address, parts: shape.parts };
}

/*
 * Normalized template. Values the adapter depends on are rebuilt rather than
 * trusted, and anything else is carried over only when wireproxy accepts it.
 */
function buildTemplate(owner) {
  const iface = owner.iface;
  const peer = owner.peer;
  const keep = (source, key, fallback) => (typeof source[key] === 'string' && source[key].trim() ? source[key].trim() : fallback);
  const lines = [
    '[Interface]',
    'Address = ' + owner.address,
    'PrivateKey = ' + String(iface.PrivateKey).trim(),
    'MTU = ' + keep(iface, 'MTU', '1420'),
  ];
  if (iface.DNS) lines.push('DNS = ' + String(iface.DNS).trim());
  lines.push('[Peer]', 'PublicKey = ' + String(peer.PublicKey).trim(), 'Endpoint = ' + String(peer.Endpoint).trim());
  const allowed = keep(peer, 'AllowedIPs', '::/0').replace(/\s+/g, '');
  lines.push('AllowedIPs = ' + (allowed.split(',').includes('::/0') ? allowed : allowed + ',::/0'));
  lines.push('PersistentKeepalive = ' + keep(peer, 'PersistentKeepalive', '15'));
  /*
   * The channel worker gives wireproxy a fresh loopback port per channel, so
   * this line is rewritten for every start; it only has to exist and be
   * loopback-bound for the template to be valid.
   */
  lines.push('[http]', 'BindAddress = ' + BIND, '');
  return lines.join('\n');
}

function existingSummary() {
  try {
    const parsed = sections(fs.readFileSync(templateFile, 'utf8'));
    return { address: parsed.interface?.Address || null, publicKey: parsed.peer?.PublicKey || null };
  } catch { return null; }
}

function writePrivate(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function mergeSettings(patch) {
  let current = {};
  try { current = JSON.parse(fs.readFileSync(settingsFile, 'utf8')) || {}; } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('data/settings.json is unreadable: ' + error.message);
  }
  const next = { ...current, ...patch };
  writePrivate(settingsFile, JSON.stringify(next, null, 2) + '\n');
}

async function verify(owner, verifyDir) {
  const { ChannelManager, isLanesBuild } = require('../lib/channels');
  const config = require('../config.json');
  if (!fs.existsSync(path.join(verifyDir, binaryName))) throw new Error('wireproxy is missing next to the template');
  if (!isLanesBuild(path.join(verifyDir, binaryName))) throw new Error('wireproxy is not the multi-lane build (1.1.3+lanes.1); use the one in app/tools');
  const log = line => process.env.SETUP_VERBOSE === '1' && console.log('  ' + line);
  const manager = new ChannelManager({
    dir: verifyDir,
    checkBinary: false,
    total: config.channels?.total || 256,
    baseIndex: config.channels?.baseIndex ?? 1,
    log,
  });
  try {
    await manager.start();
    const state = manager.snapshot();
    if (!state.online) throw new Error(state.problem || 'the tunnel did not come up');
    /*
     * A listening loopback port only proves the process runs. Fetch an echo
     * service through the tunnel and require the answer to come from the
     * tunnel's own /56, otherwise the key, peer or endpoint is wrong and
     * every model request would fail later. If curl is unavailable, setup
     * fails rather than enabling a tunnel whose egress was never verified.
     *
     * Do not pass -6: the tunnel proxy is an IPv4 loopback address, so curl
     * would try to reach 127.0.0.1 over an IPv6 socket and fail with exit 7
     * before it ever sends the request. The channel bridge is what chooses
     * IPv6 for the destination (AAAA over DoH, CONNECT by literal), so the
     * machine itself does not need an IPv6 address for this check.
     */
    // A lease gives the first lane's own loopback proxy (one tunnel, one source /64 per lane).
    const lease = await manager.acquire({ record: false });
    const proxy = lease.proxy;
    // The low byte of the fourth hextet can vary, but all 56 prefix bits match.
    const prefix = owner.parts.slice(0, 3).join(':').toLowerCase();
    let answer = '';
    let lastError = null;
    /*
     * The first request on a freshly started lane can be dropped while the
     * WireGuard handshake settles, so give the check three attempts instead of
     * reporting a working tunnel as broken.
     */
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        answer = (await curl(['-s', '--max-time', '20', '-x', proxy, 'https://api64.ipify.org'])).trim();
        break;
      } catch (error) {
        if (error.code === 'ENOENT') throw new Error('curl is required to verify the tunnel');
        lastError = error;
        if (attempt < 3) await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }
    if (!answer) {
      const exit = lastError && lastError.code !== undefined ? ' (curl exit ' + lastError.code + ')' : '';
      throw new Error('the tunnel started but no traffic came back' + exit + '; check that the Route64 tunnel is enabled and the file is current');
    }
    if (!/^[0-9a-f:]+$/i.test(answer)) throw new Error('the tunnel answered with an unexpected value: ' + answer.slice(0, 60));
    if (!samePrefix56(answer, owner.address.split('/')[0])) {
      throw new Error('traffic left through ' + answer + ' instead of the tunnel prefix ' + prefix + '::/56');
    }
    return { state, prefix, egress: answer };
  } finally {
    await manager.close();
  }
}

async function main() {
  if (disable) {
    mergeSettings({ channelsEnabled: false });
    say('Route64 channels are disabled. The tunnel files were kept in app/data/route64.');
    return;
  }

  if (check) {
    const summary = existingSummary();
    if (!summary) throw new Error('no template at app/data/route64/template.conf; run setup first');
    say('Installed tunnel: ' + summary.address);
    say('Tunnel binary:   ' + (fs.existsSync(workerBinary) ? 'present' : 'MISSING'));
    say('Channel ledger:  ' + (fs.existsSync(ledgerFile) ? 'present' : 'not created yet'));
    let settings = {};
    try { settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8')); } catch {}
    say('Channels:        ' + (settings.channelsEnabled === true ? 'enabled' : 'disabled'));
    return;
  }

  if (!input) {
    console.error('Usage: node tools/setup-route64.js <wireguard.conf> [--force]');
    console.error('       node tools/setup-route64.js --check | --disable');
    process.exitCode = 2;
    return;
  }

  const config = require('../config.json');
  /*
   * One WireGuard identity can only be live once: two wireproxy processes on
   * the same peer disrupt each other, so the gateway must be stopped first.
   */
  if (!force) {
    try {
      const live = await fetch('http://' + config.host + ':' + config.port + '/live', { signal: AbortSignal.timeout(1500) });
      if (live.ok) throw new Error('the gateway is running. Run ./stop.command first (or rerun with --force if you know it is a different install)');
    } catch (error) {
      if (/the gateway is running/.test(error.message)) throw error;
    }
  }

  const file = path.resolve(baseDir, input);
  const owner = readOwnerConfig(file);
  const previous = existingSummary();
  if (previous && previous.address !== owner.address && !force) {
    throw new Error('a different tunnel is already configured (' + previous.address + '); rerun with --force to replace it');
  }

  // Verify in a separate private directory first: a bad replacement must not
  // overwrite an existing working tunnel or its state.
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const candidate = fs.mkdtempSync(path.join(dataDir, 'route64-setup-'));
  let verified;
  try {
    writePrivate(path.join(candidate, 'template.conf'), buildTemplate(owner));
    const binary = fs.existsSync(bundledBinary) ? bundledBinary : workerBinary;
    if (!fs.existsSync(binary)) throw new Error('wireproxy is missing; rerun setup');
    fs.copyFileSync(binary, path.join(candidate, binaryName));
    if (process.platform !== 'win32') fs.chmodSync(path.join(candidate, binaryName), 0o700);
    say('Checking that the tunnel starts and answers on loopback...');
    verified = await verify(owner, candidate);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.copyFileSync(path.join(candidate, binaryName), workerBinary);
    if (process.platform !== 'win32') fs.chmodSync(workerBinary, 0o700);
    writePrivate(templateFile, buildTemplate(owner));
  } finally {
    const resolved = fs.realpathSync(candidate);
    if (path.dirname(resolved) !== fs.realpathSync(dataDir) || !path.basename(resolved).startsWith('route64-setup-')) throw new Error('Unsafe setup cleanup');
    fs.rmSync(resolved, { recursive: true, force: true });
  }
  say('Private key and files stay in app/data/route64 (git-ignored).');
  /*
   * Enable channels only after the traffic check passed. A wrong tunnel file
   * must leave the gateway on the direct connection instead of making every
   * request fail closed behind a tunnel that never carries data.
   */
  mergeSettings({ channelsEnabled: true });
  say('Route64 is configured: ' + verified.state.total + ' channels, first one is CH-' + String((verified.state.current ?? 0) + 1).padStart(3, '0') + '.');
  say('Traffic check: ' + verified.egress + ' (inside the tunnel /56).');
  say('Start the gateway with ./start.command; ./stop.command stops the gateway and its tunnel.');
}

main().catch(error => { fail(error.message); process.exitCode = 1; });
