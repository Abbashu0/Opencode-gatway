# shellcheck shell=bash
# Pick a working Node.js >= 22. A Homebrew node can be broken by a library
# upgrade (e.g. libsimdjson missing) while another install on the same
# machine still works, so every candidate is actually run, and the first one
# that answers is used. Sets NODE_BIN; returns non-zero if none works.
find_node() {
  NODE_BIN=""
  local candidates=()
  if [ -n "${OPENCODE_ADAPTER_NODE:-}" ]; then candidates+=("$OPENCODE_ADAPTER_NODE"); fi
  candidates+=(
    "$HOME/.bun/bin/node"
    "$HOME/.opencode/bin/node"
    "$HOME/.volta/bin/node"
    /opt/homebrew/bin/node
    /usr/local/bin/node
    /usr/bin/node
  )
  local f
  for f in "$HOME"/.nvm/versions/node/*/bin/node "$HOME"/.fnm/node-versions/*/installation/bin/node; do
    if [ -x "$f" ]; then candidates+=("$f"); fi
  done
  local found
  found="$(command -v node 2>/dev/null || true)"
  if [ -n "$found" ]; then candidates+=("$found"); fi
  for f in "${candidates[@]}"; do
    [ -n "$f" ] && [ -x "$f" ] || continue
    if "$f" -e 'process.exit(+process.versions.node.split(".")[0]>=22?0:1)' >/dev/null 2>&1; then
      NODE_BIN="$f"
      return 0
    fi
  done
  return 1
}
