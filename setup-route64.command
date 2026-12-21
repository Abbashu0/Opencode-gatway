#!/bin/bash
set -e
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.bun/bin:$HOME/.opencode/bin:$PATH"
if [ -f data/config.local.json ]; then
  export OPENCODE_ADAPTER_DATA="$PWD/data" OPENCODE_ADAPTER_CONFIG="$PWD/data/config.local.json"
fi
if [ "$#" -eq 0 ]; then
  echo 'Usage: ./setup-route64.command /path/to/your-wireguard.conf'
  echo 'The bundled multi-lane Wireproxy build is installed automatically.'
  exit 1
fi
if [ "${1:-}" != '--check' ] && [ "${1:-}" != '--disable' ] && [ -z "${OPENCODE_WIREPROXY:-}" ]; then
  # The gateway needs wireproxy 1.1.3+lanes.1 (one tunnel, several /64 lanes).
  # It ships in app/tools for both Mac architectures; its hash is checked first.
  case "$(uname -m)" in
    arm64) arch=arm64; checksum=c9ca16530a802ba59707da09598738fc41e13fbbdc73b73517fd6b9a8f10b422 ;;
    x86_64) arch=amd64; checksum=759d271952666d2ac58b6b7c806884e0ab361ca04de10c966edd04428c8a80d2 ;;
    *) echo 'Unsupported Mac architecture.'; exit 1 ;;
  esac
  binary="app/tools/wireproxy-lanes-darwin-$arch"
  echo "$checksum  $binary" | shasum -a 256 -c -
  chmod 700 "$binary"
  export OPENCODE_WIREPROXY="$PWD/$binary"
fi
node app/tools/setup-route64.js "$@"
