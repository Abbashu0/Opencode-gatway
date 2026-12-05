#!/bin/bash
set -e
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.bun/bin:$HOME/.opencode/bin:$PATH"
if [ -f data/config.local.json ]; then
  export OPENCODE_ADAPTER_DATA="$PWD/data" OPENCODE_ADAPTER_CONFIG="$PWD/data/config.local.json"
fi
node app/stop.js
