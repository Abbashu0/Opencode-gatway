# OpenCode Gateway for macOS

A local OpenAI-compatible Chat Completions gateway using your OpenCode CLI,
with an OpenTUI dashboard and optional Route64 IPv6 channels. This branch is
for macOS, including Apple Silicon (M4) and Intel. The gateway listens only
on `127.0.0.1:8095`.

## Requirements

- macOS, Git, internet access, Node.js 22 or newer, and OpenCode CLI.
- Bun 1.3.14 or newer for OpenTUI; without it a plain monitor is used.
- For channels, your own Route64 account and a WireGuard tunnel with a routed
  IPv6 /56. The tunnel's transfer /64 alone is not sufficient.

Get Node from [nodejs.org](https://nodejs.org/), OpenCode from its
[official documentation](https://opencode.ai/docs/), and Bun from
[bun.sh](https://bun.sh/). Follow the official installers and restart
Terminal if a command is not found. Git may prompt for Apple Command Line Tools.

## Install manually

```sh
git clone --single-branch --branch macos https://github.com/Abbashu0/Opencode-gatway.git OpenCode-Gateway-macOS
cd OpenCode-Gateway-macOS
node --version
opencode --version
bun --version
./start.command
```

The first start installs locked dashboard dependencies in `app/node_modules`.
Install Node, Bun and OpenCode separately. The dashboard shows the local URL
and key under CLIENT CONNECTION. `Q` closes only the dashboard; the power
button or `./stop.command` stops the gateway and its own tunnel.

## Configure your own Route64 tunnel

1. Stop the gateway: `./stop.command`. Do not run the same WireGuard identity
   elsewhere during setup or while the gateway uses it.
2. Sign in or register at [Route64 Manager](https://manager.route64.org/).
   Create an IPv6 tunnelbroker tunnel using WireGuard and find its **routed
   /56**. Route64 separately assigns a transfer /64.
3. Download its WireGuard `.conf` to a private location. If the `[Interface]`
   `Address` contains only the transfer /64, replace that line with an
   address from the routed /56, for example `<routed-prefix>::2/56`. Keep
   the other fields unchanged. Never share the file or its private key.
4. Run setup with the real path, for example:

   ```sh
   ./setup-route64.command "$HOME/Downloads/route64.conf"
   ```

   Setup installs the bundled, checksum-verified multi-lane Wireproxy build,
   stores the configuration in ignored local data, and enables channels only
   after verifying IPv6 egress through the /56. It does not change system routes.
5. Start the gateway with `./start.command`. In another Terminal in this
   folder, run `./verify-macos.command`. This checks readiness and the active
   channel, then sends short free-model streaming and tool-call requests.
   `RESULT: ALL CHECKS PASSED` covers those checks, not every model.

An agent can perform setup with your participation by reading
[`agent-setup.md`](agent-setup.md). Sign in personally. To inspect or disable
channels use `./setup-route64.command --check` or `--disable`; stop first.

## Several channels at once

- **One tunnel, many lanes.** Route64 routes the whole `/56` to your one
  WireGuard identity. The bundled Wireproxy (1.1.3+lanes.1, files
  `app/tools/wireproxy-lanes-darwin-arm64` and `-amd64`, patch and rebuild
  steps in `app/tools/wireproxy-lanes/README.md`) opens one tunnel holding one
  address per `/64` and dials each connection from the lane it is asked for.
  Nothing in Route64 or the WireGuard file changes. Never run a second tunnel
  with the same key.
- **ACTIVE CHANNELS (1-50, default 1).** TODAY shows
  `ACTIVE CHANNELS [ - ] n [ + ]`, the running turns and the open lanes
  (`CH-002 ·3`). Click the buttons or press `[` / `]`. The value is saved as
  `activeChannels` in `app/data/settings.json`;
  `POST /admin/channels/active {"active":n}` does the same.
- **Five turns per channel.** Up to 5 turns run per active channel
  (`channels.perChannel`): 1 channel runs 5, 4 run 20. The rest wait in the
  queue. Each running turn is one OpenCode process (about 340 MB measured on
  Windows); there is no per-minute start cap, and the optional
  `minFreeMemMB` free-RAM guard is off by default (macOS counts cache as used).
- Each conversation stays on its lane, tool continuations included; new
  conversations go to the least loaded lane. A lane that has not served yet
  admits one turn first; a refused lane leaves the open set and the next
  unlimited lane replaces it, with no cooling pause. A limited lane is replaced
  without restarting the tunnel. A lane whose free limit is confirmed stays
  closed until 00:15 UTC (shown with `~`), because OpenCode's one-hour retry
  time does not reopen it.
- `start.command` runs `app/supervisor.js`, which restarts the gateway after an
  unexpected exit and logs the exit code in `app/data/adapter.log`. A stop from
  `stop.command` or the power button is never undone.

An existing install switches to the bundled build on its first start after
`./update.command`; the tunnel file and channel ledger are kept.

## Connect and update

Use `http://127.0.0.1:8095/v1` and the local key shown in the dashboard.
Only Chat Completions is supported; `/v1/responses` is not. Model availability
and capabilities vary. Channels do not guarantee available quota.

The context/output limits and text/image capability declared for Seaglass
Alpha, Tidepool Alpha, SubQ Savant 1.4 and Tinsel Alpha reflect OpenCode's
published model data, cross-checked with models.dev on 2026-12-06. Their tool
support is catalogue-declared; individual tool/image paths and maximum limits
have not been independently live-tested here. The gateway does not support the
PDF/audio/video inputs listed for some models. Catalogue limits are not a
guarantee of available quota. Sources: [Seaglass](https://opencode.ai/data/unknown/seaglass-alpha),
[Tidepool](https://opencode.ai/data/unknown/tidepool-alpha),
[SubQ](https://opencode.ai/data/subquadratic/subq-savant-1-4),
[Tinsel](https://opencode.ai/data/unknown/tinsel-alpha), and
[models.dev](https://models.dev/api.json).

The dashboard's EST. USD is a comparison against the dated paid reference in
`app/lib/reference-pricing.json`, not the free OpenCode charge. Each rate
names its source; stealth models and models without a verified reference remain
unpriced. Past saved estimates are not retroactively recalculated.

Finish active work, stop with `./stop.command`, run `./update.command`, then
`./start.command`. Updates are fast-forward only and refuse tracked changes.
Usage, tunnel credentials and channel state in `app/data/` stay local and
are ignored by Git. Never share that directory, WireGuard files or credentials.

## Verification status

Previous GitHub-hosted Apple Silicon and Intel tests exercised Route64 egress
using the owner's tunnel and obtained a live gateway model answer. That does
not prove another account, network, tunnel, model or later version will work;
run `verify-macos.command` on the target Mac.
