#!/bin/bash
set -e
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.bun/bin:$HOME/.opencode/bin:$PATH"
if [ -f data/config.local.json ]; then
  export OPENCODE_ADAPTER_DATA="$PWD/data" OPENCODE_ADAPTER_CONFIG="$PWD/data/config.local.json"
fi
. ./find-node.sh
if ! find_node; then
  echo 'A working Node.js 22+ was not found. If Homebrew Node is broken, reinstall it (brew reinstall node) or install Node from https://nodejs.org/'
  exit 1
fi
export OPENCODE_ADAPTER_NODE="$NODE_BIN"
export PATH="$(dirname "$NODE_BIN"):$PATH"
exec "$NODE_BIN" app/tools/verify-macos.js
