#!/bin/bash
set -e
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.bun/bin:$HOME/.opencode/bin:$PATH"
if ! command -v node >/dev/null || ! node -e 'process.exit(+process.versions.node.split(".")[0]>=22?0:1)'; then
  echo 'Node.js 22 or newer is required: https://nodejs.org/'
  exit 1
fi
if ! command -v opencode >/dev/null; then
  echo 'Install OpenCode first: https://opencode.ai/download'
  exit 1
fi
if [ -f data/config.local.json ]; then
  export OPENCODE_ADAPTER_DATA="$PWD/data" OPENCODE_ADAPTER_CONFIG="$PWD/data/config.local.json"
fi
if [ ! -d app/node_modules/@opentui/core ]; then
  echo 'Installing dashboard dependencies...'
  npm --prefix app install
fi
if ! command -v bun >/dev/null; then
  echo 'Bun is not installed. The basic dashboard will be used. Install Bun from https://bun.sh/ for OpenTUI.'
fi
exec node app/start.js "$@"
