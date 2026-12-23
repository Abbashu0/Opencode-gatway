#!/bin/bash
# Full health check for a Mac install. Sends nothing to the model.
# It never prints the API key, settings contents, tunnel files or prompts.
set -u
cd "$(dirname "$0")"
ROOT="$PWD"
if [ -f data/config.local.json ]; then
  export OPENCODE_ADAPTER_DATA="$PWD/data" OPENCODE_ADAPTER_CONFIG="$PWD/data/config.local.json"
fi
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.bun/bin:$HOME/.opencode/bin:$PATH"

PASS=0; WARN=0; FAIL=0
ok()   { echo "PASS: $1"; PASS=$((PASS+1)); }
warn() { echo "WARN: $1"; WARN=$((WARN+1)); }
bad()  { echo "FAIL: $1"; FAIL=$((FAIL+1)); }

echo "== Versions"
sw_vers 2>/dev/null | tr '\n\t' '  '; echo
uname -m

. ./find-node.sh
if find_node; then
  ok "Node >= 22 works: $NODE_BIN"
  export OPENCODE_ADAPTER_NODE="$NODE_BIN"
  export PATH="$(dirname "$NODE_BIN"):$PATH"
else
  bad "No working Node.js >= 22 found"
fi

for c in opencode bun git npm curl; do
  if command -v "$c" >/dev/null 2>&1; then
    printf 'PASS: %s -> %s\n' "$c" "$(command -v "$c")"
    PASS=$((PASS+1))
  else
    warn "$c not found in PATH"
  fi
done
opencode --version 2>/dev/null | sed 's/^/INFO: opencode /' || warn "opencode --version failed"
bun --version 2>/dev/null | sed 's/^/INFO: bun /' || warn "bun --version failed"

echo
echo "== Files and permissions"
for f in start.command stop.command verify-macos.command update.command setup-route64.command find-node.sh app/tools/wireproxy-lanes-darwin-arm64 app/tools/wireproxy-lanes-darwin-amd64 app/tools/wireproxy-lanes/apply.js app/supervisor.js; do
  if [ -e "$f" ]; then ok "present: $f"; else bad "missing: $f"; fi
done
for f in start.command stop.command verify-macos.command update.command setup-route64.command; do
  if [ -x "$f" ]; then ok "executable: $f"; else bad "not executable: $f"; fi
done
for f in start.command stop.command verify-macos.command update.command setup-route64.command find-node.sh; do
  if bash -n "$f" 2>/dev/null; then ok "bash syntax: $f"; else bad "bash syntax: $f"; fi
done
for d in "$ROOT" "$ROOT/data" "$ROOT/data/route64"; do
  if [ -d "$d" ] && [ -w "$d" ]; then ok "writable: ${d#"$ROOT"/}"; else bad "not writable: ${d#"$ROOT"/}"; fi
done
if [ -f data/route64/template.conf ]; then ok "tunnel template present"; else bad "tunnel template missing: data/route64/template.conf"; fi
if [ -f data/config.local.json ]; then ok "local config present"; else warn "data/config.local.json missing (defaults will be used)"; fi
if [ -f app/node_modules/@opentui/core/package.json ]; then ok "dashboard dependencies installed"; else warn "dashboard dependencies missing; next ./start.command will install them"; fi

echo
echo "== Git remote state"
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "INFO: branch $(git branch --show-current 2>/dev/null)"
  echo "INFO: HEAD $(git rev-parse --short HEAD 2>/dev/null)"
  git fetch -q origin 2>/dev/null || warn "git fetch failed (offline?)"
  BEHIND=$(git rev-list --count HEAD..origin/macos 2>/dev/null || echo "?")
  AHEAD=$(git rev-list --count origin/macos..HEAD 2>/dev/null || echo "?")
  echo "INFO: behind origin/macos = $BEHIND, ahead = $AHEAD"
  if git diff --quiet && git diff --cached --quiet; then ok "no tracked local changes"; else warn "tracked local changes present; update.command will refuse until committed or stashed"; fi
else
  bad "not a git checkout"
fi

echo
echo "== Gateway"
LIVE=$(curl -s -m 5 http://127.0.0.1:8095/live 2>/dev/null || true)
if [ "$LIVE" = '{"ok":true}' ]; then ok "gateway live on 127.0.0.1:8095"; else bad "gateway not answering on 127.0.0.1:8095 (expected {\"ok\":true}, got: ${LIVE:-empty})"; fi

if [ -z "${NODE_BIN:-}" ]; then
  bad "skipped gateway checks: no working Node found above"
else
  "$NODE_BIN" -e '
const fs = require("fs"), path = require("path");
const root = process.cwd();
const cfgPath = process.env.OPENCODE_ADAPTER_CONFIG || path.join(root, "app/config.json");
const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
const base = "http://127.0.0.1:" + cfg.port;
const H = { authorization: "Bearer " + cfg.apiKey };
const get = async (p) => fetch(base + p, { headers: H, signal: AbortSignal.timeout(20000) });
const out = (ok, label, extra = "") => console.log((ok ? "PASS: " : "FAIL: ") + label + (extra ? " - " + extra : ""));
(async () => {
  try {
    const readyRes = await get("/ready");
    const ready = await readyRes.json().catch(() => ({}));
    out(readyRes.ok && ready.ready === true, "gateway ready", JSON.stringify(ready.problem || "").slice(0, 160));
    if (!readyRes.ok) return;
    const health = await (await get("/health")).json();
    out(!!health.catalog?.ok, "live catalogue ok", health.catalog?.ok ? "" : String(health.catalog?.reason || ""));
    out(!!health.catalog?.executableVersion, "OpenCode executable version known", String(health.catalog?.executableVersion || ""));
    console.log("INFO: executableSource=" + (health.catalog?.executableSource || "?"));
    const ch = health.channels || {};
    out(ch.enabled === true, "channels enabled");
    out(ch.online === true, "tunnel online", ch.problem ? String(ch.problem).slice(0, 160) : "");
    console.log("INFO: channels active=" + JSON.stringify(ch.active || []) + " target=" + (ch.target ?? "?") + " limited=" + (ch.limited ?? "?") + " gate=" + JSON.stringify(ch.gate || null));
    const models = await (await get("/v1/models")).json();
    const list = models.data || [];
    out(Array.isArray(list) && list.length > 0, "models endpoint returns models", list.length + " models");
    for (const id of ["deepseek-v4.1-flash-free", "flint-v1.1-free", "muse-ember-1.1-free"]) {
      const m = list.find(x => x.id === id);
      out(!!m, "model present: " + id, m ? ("ctx=" + m.context_window + " out=" + m.max_output_tokens + " tools=" + m.tool_support + " images=" + m.supports_images) : "missing");
    }
    const tel = await (await get("/admin/telemetry")).json().catch(() => ({}));
    const gate = tel.channels?.gate || ch.gate || {};
    out(gate.state !== "cooling", "lane gate not cooling", JSON.stringify(gate));
  } catch (e) {
    out(false, "gateway checks", String(e && e.message || e).slice(0, 200));
  }
})();
' 2>/dev/null || bad "gateway checks crashed (see above for version/file results)"
fi

echo
echo "== Tunnel binary"
case "$(uname -m)" in arm64) ARCH=arm64;; x86_64) ARCH=amd64;; *) ARCH="";; esac
if [ -n "$ARCH" ]; then
  BIN="app/tools/wireproxy-lanes-darwin-$ARCH"
  if [ -x "$BIN" ]; then
    V=$("$BIN" --version 2>&1 | head -1)
    case "$V" in *"1.1.3+lanes"*) ok "bundled wireproxy runs ($V)";; *) bad "bundled wireproxy version unexpected: $V";; esac
  else
    bad "bundled wireproxy missing or not executable: $BIN"
  fi
else
  warn "unknown Mac architecture: $(uname -m)"
fi
SIDE="data/route64/wireproxy"
if [ -f "$SIDE" ]; then
  V2=$("$SIDE" --version 2>&1 | head -1 || true)
  case "$V2" in *"1.1.3+lanes"*) ok "installed wireproxy is the lanes build";; *) warn "installed wireproxy is not the lanes build (version: ${V2:-unknown}); gateway will replace it on start";; esac
else
  warn "installed wireproxy not present yet; setup/start will install it"
fi

echo
echo "RESULT: PASS=$PASS WARN=$WARN FAIL=$FAIL"
echo "Share the lines above without passwords or key values."
