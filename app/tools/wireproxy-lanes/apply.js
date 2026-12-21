'use strict';
/*
 * Applies the "lanes" change to a wireproxy v1.1.3 source tree that has been
 * vendored with `go mod vendor`:
 *
 *   node apply.js <wireproxy-1.1.3 directory>
 *
 * The change lets one WireGuard tunnel carry several source addresses at once.
 * All addresses listed in [Interface] Address are already assigned to the
 * netstack NIC; an HTTP CONNECT that carries a `Wireproxy-Source: <address>`
 * header is dialled from that address. An address that is not assigned is
 * refused with 403. A request without the header behaves exactly as before.
 * See README.md next to this file.
 */
const fs = require('node:fs');
const path = require('node:path');
const dir = process.argv[2];
if (!dir) { console.error('usage: node apply.js <wireproxy source dir>'); process.exit(1); }

function patch(file, pairs) {
  const f = path.join(dir, file);
  let s = fs.readFileSync(f, 'utf8').split('\r\n').join('\n');
  if (s.includes('Wireproxy-Source') || s.includes('DialContextTCPAddrPortFrom(')) { console.log('already patched', file); return; }
  for (const [a, b] of pairs) {
    const n = s.split(a).length - 1;
    if (n !== 1) throw Error(`${file}: expected 1 match, got ${n} for: ${a.slice(0, 70)}`);
    s = s.replace(a, () => b);
  }
  fs.writeFileSync(f, s);
  console.log('patched', file);
}

patch('vendor/golang.zx2c4.com/wireguard/tun/netstack/tun.go', [[
  'func (net *Net) DialContextTCP(ctx context.Context, addr *net.TCPAddr) (*gonet.TCPConn, error) {',
  `// DialContextTCPAddrPortFrom dials raddr with the connection bound to the
// local address laddr, which must be assigned to the NIC (wireproxy lanes).
func (net *Net) DialContextTCPAddrPortFrom(ctx context.Context, laddr netip.Addr, raddr netip.AddrPort) (*gonet.TCPConn, error) {
	fa, pn := convertToFullAddr(raddr)
	la := tcpip.FullAddress{NIC: 1, Addr: tcpip.AddrFromSlice(laddr.AsSlice())}
	return gonet.DialTCPWithBind(ctx, net.stack, la, fa, pn)
}

func (net *Net) DialContextTCP(ctx context.Context, addr *net.TCPAddr) (*gonet.TCPConn, error) {`,
]]);

patch('http.go', [
  ['import (\n\t"bufio"\n\t"bytes"\n', 'import (\n\t"bufio"\n\t"bytes"\n\t"net/netip"\n'],
  ['const proxyAuthHeaderKey = "Proxy-Authorization"\n',
   'const proxyAuthHeaderKey = "Proxy-Authorization"\n\n// sourceHeaderKey selects the tunnel source address of one CONNECT (lanes).\nconst sourceHeaderKey = "Wireproxy-Source"\n'],
  ['\tdial func(network, address string) (net.Conn, error)\n',
   '\tdial func(network, address string) (net.Conn, error)\n\t// dialFrom dials from one of the assigned tunnel addresses (lanes).\n\tdialFrom func(source netip.Addr, address string) (net.Conn, error)\n\tsources  map[netip.Addr]bool\n'],
  ['\tpeer, err = s.dial("tcp", addr)\n\tif err != nil {\n\t\treturn peer, fmt.Errorf("tun tcp dial failed: %w", err)\n\t}\n\n\t_, err = conn.Write([]byte("HTTP/1.1 200 Connection established\\r\\n\\r\\n"))',
   '\tif value := strings.TrimSpace(req.Header.Get(sourceHeaderKey)); value != "" {\n\t\tsource, perr := netip.ParseAddr(value)\n\t\tif perr != nil || !s.sources[source] || s.dialFrom == nil {\n\t\t\t_ = responseWith(req, http.StatusForbidden).Write(conn)\n\t\t\treturn nil, fmt.Errorf("source address %q is not assigned to the tunnel", value)\n\t\t}\n\t\tpeer, err = s.dialFrom(source, addr)\n\t} else {\n\t\tpeer, err = s.dial("tcp", addr)\n\t}\n\tif err != nil {\n\t\t_ = responseWith(req, http.StatusBadGateway).Write(conn)\n\t\treturn peer, fmt.Errorf("tun tcp dial failed: %w", err)\n\t}\n\n\t_, err = conn.Write([]byte("HTTP/1.1 200 Connection established\\r\\n\\r\\n"))'],
  ['\tpeer, err = s.dial("tcp", addr)\n\tif err != nil {\n\t\treturn peer, fmt.Errorf("tun tcp dial failed: %w", err)\n\t}\n\n\terr = req.Write(peer)',
   '\treq.Header.Del(sourceHeaderKey)\n\tpeer, err = s.dial("tcp", addr)\n\tif err != nil {\n\t\treturn peer, fmt.Errorf("tun tcp dial failed: %w", err)\n\t}\n\n\terr = req.Write(peer)'],
]);

patch('routine.go', [[
  '\tserver := &HTTPServer{\n\t\tconfig: config,\n\t\tdial:   vt.Tnet.Dial,\n\t\tauth:   CredentialValidator{config.Username, config.Password},\n\t}\n',
  `\tsources := make(map[netip.Addr]bool)\n\tfor _, addr := range vt.Conf.Endpoint {\n\t\tsources[addr] = true\n\t}\n\tserver := &HTTPServer{\n\t\tconfig:  config,\n\t\tdial:    vt.Tnet.Dial,\n\t\tauth:    CredentialValidator{config.Username, config.Password},\n\t\tsources: sources,\n\t\tdialFrom: func(source netip.Addr, address string) (net.Conn, error) {\n\t\t\tendpoint, err := parseAddressPort(address)\n\t\t\tif err != nil {\n\t\t\t\treturn nil, err\n\t\t\t}\n\t\t\ttarget, err := vt.resolveToAddrPort(endpoint)\n\t\t\tif err != nil {\n\t\t\t\treturn nil, err\n\t\t\t}\n\t\t\tif target.Addr().Is4() != source.Is4() {\n\t\t\t\treturn nil, errors.New("source and target address families differ")\n\t\t\t}\n\t\t\tctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)\n\t\t\tdefer cancel()\n\t\t\treturn vt.Tnet.DialContextTCPAddrPortFrom(ctx, source, *target)\n\t\t},\n\t}\n`,
]]);

patch('cmd/wireproxy/main.go', [['var version = "1.0.8-dev"', 'var version = "1.1.3+lanes.1"']]);
