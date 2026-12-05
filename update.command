#!/bin/bash
set -e
cd "$(dirname "$0")"
if [ ! -d .git ]; then echo 'Clone the Git repository before updating.'; exit 1; fi
if curl -fsS --max-time 2 http://127.0.0.1:8095/live >/dev/null 2>&1; then
  echo 'Stop the gateway before updating.'; exit 1
fi
if ! git diff --quiet || ! git diff --cached --quiet; then
  echo 'Tracked files have local changes; update cancelled.'; exit 1
fi
GIT_TERMINAL_PROMPT=0 git pull --ff-only
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.bun/bin:$HOME/.opencode/bin:$PATH"
if command -v npm >/dev/null; then npm --prefix app install; fi
echo 'Updated. Your local data was preserved.'
