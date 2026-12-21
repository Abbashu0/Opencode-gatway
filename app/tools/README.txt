Wireproxy 1.1.3+lanes.1
=======================

wireproxy-lanes-darwin-arm64 and wireproxy-lanes-darwin-amd64 are wireproxy
1.1.3 with the multi-lane change in wireproxy-lanes/ (one tunnel, one address
per /64 lane). setup-route64.command checks their SHA-256 before installing.
The channel manager uses loopback proxies; system routes are not changed.

Upstream: https://github.com/pufferffish/wireproxy (ISC licence)

ISC licence notice
------------------

Copyright (c) 2026 Tsz Fung Wong <im@windtfw.com>

Permission to use, copy, modify, and distribute this software for any purpose
with or without fee is hereby granted, provided that the above copyright notice
and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR
OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
PERFORMANCE OF THIS SOFTWARE.
