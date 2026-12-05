#!/bin/bash
set -e
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.bun/bin:$HOME/.opencode/bin:$PATH"
if [ -f data/config.local.json ]; then
  export OPENCODE_ADAPTER_DATA="$PWD/data" OPENCODE_ADAPTER_CONFIG="$PWD/data/config.local.json"
fi
if [ "$#" -eq 0 ]; then
  echo 'Usage: ./setup-route64.command /path/to/your-wireguard.conf'
  echo 'Wireproxy is installed automatically when needed.'
  exit 1
fi
if [ "${1:-}" != '--check' ] && [ "${1:-}" != '--disable' ]; then
  if [ -z "${OPENCODE_WIREPROXY:-}" ] && command -v wireproxy >/dev/null; then
    export OPENCODE_WIREPROXY="$(command -v wireproxy)"
  fi
  if [ -z "${OPENCODE_WIREPROXY:-}" ]; then
    case "$(uname -m)" in
      arm64) arch=arm64; checksum=28d34342c48c309b628d9c06ab4efc05b82fba49821f360605c02139c02547a5 ;;
      x86_64) arch=amd64; checksum=5d89742a0f381d9508d3ad828a0d300dceee24fa49015427eaff42a23f7a50bd ;;
      *) echo 'Unsupported Mac architecture for automatic Wireproxy installation.'; exit 1 ;;
    esac
    tmpdir="$(mktemp -d "${TMPDIR:-/tmp}/opencode-route64.XXXXXX")"
    trap 'rm -f "$tmpdir/wireproxy" "$tmpdir/wireproxy.tar.gz"; rmdir "$tmpdir" 2>/dev/null || true' EXIT
    echo 'Downloading the official Wireproxy release for this Mac...'
    curl -fsSL --retry 2 -o "$tmpdir/wireproxy.tar.gz" "https://github.com/windtf/wireproxy/releases/download/v1.1.3/wireproxy_darwin_${arch}.tar.gz"
    echo "$checksum  $tmpdir/wireproxy.tar.gz" | shasum -a 256 -c -
    tar -xzf "$tmpdir/wireproxy.tar.gz" -C "$tmpdir" wireproxy
    chmod 700 "$tmpdir/wireproxy"
    export OPENCODE_WIREPROXY="$tmpdir/wireproxy"
  fi
fi
node app/tools/setup-route64.js "$@"
