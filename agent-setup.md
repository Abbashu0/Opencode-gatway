# Agent setup: OpenCode Gateway on macOS

Assist the Mac owner with their own gateway and Route64 account. This guide is
for the `macos` branch. Follow the owner's instructions and your own browser
takeover, manual-control and permission rules.

## Privacy and safety

- Open a visible browser and let the owner enter passwords, MFA and approval
  prompts themselves. Never request or record credentials in chat.
- The WireGuard config contains a private key. Do not print, paste, transmit,
  commit or show it in screenshots. Do not print `app/data/` or local API keys.
  Share only sanitized outcomes.
- Preserve existing local data, settings, history and unrelated work. Do not
  stop unrelated processes or change system routing, firewall or proxy settings.
  Do not run one tunnel identity on two devices or processes simultaneously.
- Never promise unlimited requests or treat a listening port as proof of a
  working model response.

## 1. Inspect prerequisites

Confirm macOS (`uname -s`, `uname -m`) and that this folder contains
`start.command`, `setup-route64.command` and `app/`. Check Git, Node 22+,
OpenCode CLI and Bun 1.3.14+ using their version commands. If missing, use
official installation instructions: [Node](https://nodejs.org/),
[OpenCode](https://opencode.ai/docs/), [Bun](https://bun.sh/). Explain system
changes; let the owner complete authentication or approval prompts.

Inspect `http://127.0.0.1:8095/live` before starting. If occupied, identify
the owner; never stop an unrelated service. Run `./start.command --background`,
check `/live`, `/ready`, and the live model catalogue. If the gateway is
already configured, preserve and assess its existing tunnel before changes.
Stop the gateway using `./stop.command` before configuring a tunnel.

## 2. The owner's Route64 tunnel

Open [Route64 Manager](https://manager.route64.org/) in a visible browser.
Hand control to the owner to sign in or register and complete MFA; wait for
their return. Read the actual interface rather than assuming exact labels.
After they return control, operate the browser to create or select their own
enabled IPv6 tunnelbroker tunnel using WireGuard. Involve the owner for choices
or approvals you cannot make. Confirm it has a routed IPv6 /56, distinct from
the link's transfer /64.

Download the WireGuard configuration to an owner-private location. Inspect its
shape locally without printing values: `[Interface]` requires `PrivateKey`
and one IPv6 `Address` inside the routed /56; `[Peer]` requires `PublicKey`
and `Endpoint`. If the address is the transfer /64, replace only that line
using the routed /56 shown by the manager and an address ending in `::2/56`.
Do not fabricate a prefix or change other fields.

## 3. Configure and verify

With the gateway stopped, run the following with the owner's actual file path:

```sh
./setup-route64.command "/absolute/private/path/to/route64.conf"
```

The script installs the bundled, checksum-verified multi-lane Wireproxy build
(1.1.3+lanes.1) and verifies egress
inside the /56 before enabling channels. A failed traffic check is not a
successful setup. Do not work around an explicit provider network restriction.

Start `./start.command --background`, then run `./verify-macos.command`.
Require `RESULT: ALL CHECKS PASSED`: this checks readiness, catalogue, active
channel, a streamed free-model answer, tool call and continuation, and a
channel counter increase. If the provider rejects a request, report a sanitized
error and distinguish it from tunnel readiness; do not claim success.

Start `./start.command` to display the dashboard. Tell the owner where the
base URL and local key appear without reproducing the key in your report. The
power button toggles the gateway; `Q` closes only the dashboard. To update,
stop, run `./update.command`, restart and verify again.

Report observed checks, failures and whether the owner's tunnel carried model
requests. Do not claim that untested models or future requests will work.
Leave the owner's original download untouched unless asked to remove it.

## 4. Several channels at once

Check `app/data/route64/wireproxy --version` prints `1.1.3+lanes.1`; the
gateway installs the bundled build itself on start, and otherwise rerun
`./setup-route64.command`. Open three lanes:

```sh
curl -s -X POST -H "authorization: Bearer oc-engine" -H "content-type: application/json" -d '{"active":3}' http://127.0.0.1:8095/admin/channels/active
```

Require `{"ok":true,"active":3,…,"running":15,"perChannel":5}`. After three
parallel requests `/health` must show three ids in `channels.active`,
`channels.gate.state` `open` and `calls` above zero on more than one of those
rows. Set the number back to what the owner wants (default 1).

The running limit is active channels × 5 and each running turn is one OpenCode
process; do not suggest more active channels than the Mac can hold. Each
conversation stays on one lane; three fresh lanes refused in a row pause new
lanes for 15 minutes. Never start a second tunnel with the same key.
`app/supervisor.js` restarts the gateway after an unexpected exit;
`./stop.command` is never undone. Rebuilding the binaries needs portable Go
(`app/tools/wireproxy-lanes/README.md`); a normal install does not.

## Web search (gateway side)

Every model gets a `gateway_web_search` tool. The gateway runs the search itself through Exa's public MCP endpoint (`https://mcp.exa.ai/mcp`, no key), so search works in any client app, not only ZCode. A model may search up to 5 times per client turn; after that the tool is removed and the model must answer.

Config in `config.local.json`: `"webSearch": { "enabled": true, "perTurn": 5 }`. Set `enabled` to `false` to turn it off.

ZCode's own WebSearch tool still fails with these models, because it is provider-native and only works with Anthropic-kind providers. Models use `gateway_web_search` instead. WebFetch works as before.
