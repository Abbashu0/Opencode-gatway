# wireproxy 1.1.3+lanes.1

`app/tools/wireproxy.exe` is wireproxy v1.1.3 (https://github.com/pufferffish/wireproxy,
ISC licence, source tarball SHA-256 `b62e925d9efe402a14c6501dfa56137c49ece6a5be264095295d2565d747b1c7`)
with the small change in `apply.js`.

Why: one Route64 WireGuard identity can only be live in one process, but
Route64 routes the whole /56 to that peer. With the change, one tunnel holds
one address per /64 lane (`Address = <lane0>/128, <lane1>/128, ...`) and an
HTTP `CONNECT` with the header `Wireproxy-Source: <address>` is dialled from
that address. An address not in `Address` is refused (403). Without the header
nothing changes. The gateway's per-lease loopback proxies add the header.

Rebuild (Windows, portable Go, no admin):

1. Download Go (go.dev/dl, check the SHA-256) and the v1.1.3 source tarball.
2. In the extracted `wireproxy-1.1.3`: `go mod vendor`, then `node apply.js .`
3. `set CGO_ENABLED=0` and `go build -trimpath -ldflags "-s -w" -o wireproxy.exe ./cmd/wireproxy`
4. `wireproxy.exe --version` must print `1.1.3+lanes.1`.

Verified 2026-12-22 with the owner's tunnel: five lanes fetched
`https://api6.ipify.org` in parallel through one tunnel and each answered
with its own /64; a request without the header used the first address; an
unassigned source was refused.
