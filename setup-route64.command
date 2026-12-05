#!/bin/bash
set -e
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.bun/bin:$HOME/.opencode/bin:$PATH"
if [ -f data/config.local.json ]; then
  export OPENCODE_ADAPTER_DATA="$PWD/data" OPENCODE_ADAPTER_CONFIG="$PWD/data/config.local.json"
fi
if [ "$#" -eq 0 ]; then
  echo 'Usage: ./setup-route64.command /path/to/your-wireguard.conf'
  echo 'Install wireproxy separately and make it available on PATH.'
  exit 1
fi
if command -v wireproxy >/dev/null; then export OPENCODE_WIREPROXY="$(command -v wireproxy)"; fi
node app/tools/setup-route64.js "$@"
