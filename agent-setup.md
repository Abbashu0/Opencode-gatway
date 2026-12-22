# Agent setup guide

You are a coding agent installing this gateway on the owner's own Windows computer, including their own Route64 tunnel, so the free-model limit is spread over many addresses instead of one. Follow the steps in order. The owner does exactly two things: approving installs you cannot do, and typing their Route64 password in a browser window you open for them.

## Rules

- Work inside this clone. Keep any existing `app/data/`, tunnel files and usage history.
- Never print, transmit or commit: the tunnel `PrivateKey`, the gateway API key, passwords, or `app/data/settings.json` contents.
- Never claim a step worked from a started process alone. Verify with the exact check given.
- Do not change Windows routing, the system proxy, firewall rules or a WireGuard GUI install. All networking here is inside the gateway's own processes.
- If a browser step needs the owner, open a real visible browser and wait; do not guess the owner's credentials.
- One tunnel identity may be live once. Stop the gateway before touching the tunnel.

## 0. Prerequisites

1. Confirm the repository root contains `start.cmd`, `stop.cmd`, `update.cmd`, `setup-route64.cmd` and the `app` directory.
2. Confirm Windows x64 and Git: `git --version`.
3. Check `node --version` and `opencode --version` if present. Do not install a parallel copy because PATH is empty — the bundled installer checks known locations and fetches what is missing, so use it.
4. Check that `http://127.0.0.1:8095/live` is free. If something already answers, identify it before stopping it.

## 1. Install and prove the plain gateway

1. Run `cmd /c start.cmd /bg` from the root and let the installer finish. It reuses suitable Node.js, OpenCode CLI and Bun when present, and downloads only what is missing.
2. Verify `curl -s http://127.0.0.1:8095/live` returns `{"ok":true}` and `curl -s http://127.0.0.1:8095/ready` reports `"ready":true`.
3. Prove one real answer before adding the tunnel:

```bat
curl -s -H "authorization: Bearer oc-engine" -H "content-type: application/json" -d "{\"model\":\"deepseek-v4.1-flash-free\",\"messages\":[{\"role\":\"user\",\"content\":\"Reply with OK\"}],\"max_completion_tokens\":64}" http://127.0.0.1:8095/v1/chat/completions
```

A `200` with assistant text is the baseline. If it fails, fix that before Route64: a later tunnel step only makes the same failure look different.

4. Stop the gateway with `cmd /c app\stop.cmd` (the copy inside `app/` pauses; the root wrapper passes through).

## 2. Create the owner's own Route64 tunnel (browser, owner signs in)

1. Open a **visible** browser window at <https://manager.route64.org/> and ask the owner to sign in, or to create the free account first if they have none. Do not take their password.
2. In the manager, use the **tunnelbroker** section and create one IPv6 tunnel: pick a location and settings the owner accepts. Do not invent field names; read the page.
3. The page shows two different networks: a transfer `/64` for the link and a routed `/56`. **The gateway needs the routed `/56`.** The interface `Address` line must look like `<routed-prefix>::2/56`.
4. Download the WireGuard configuration for the tunnel (a `.conf` file) and save it to a private path, for example `%TEMP%\route64.conf`. Do not paste its contents into chat or logs.
5. Check the downloaded file before going on. The `[Interface]` section must have `Address = …::2/56` and a `PrivateKey`; the `[Peer]` section must have `PublicKey` and an `Endpoint` of `host:port`.
   - If `Address` ends in `/64`, take the routed `/56` address from the tunnel page and replace just that line (keep `::2`), then continue.
   - If the tunnel page has no routed `/56`, the tunnel type is wrong; go back to step 2.
6. Make sure the tunnel is enabled in the Route64 manager. `setup-route64.cmd` downloads a page through the tunnel and fails if it cannot.

## 3. Configure the gateway with that tunnel

```bat
cmd /c setup-route64.cmd "%TEMP%\route64.conf"
```

What it does and what you must see:

- Copies the key and peer into `app/data/route64/template.conf` (mode 600), installs `wireproxy.exe`, starts one channel, and fetches `https://api64.ipify.org` through it. Channels are enabled in `app/data/settings.json` only after that fetch succeeds.
- Success ends with `Route64 is configured: 256 channels …` and `Traffic check: <address> (inside the tunnel /56).` The window then waits about five seconds and closes; no key press is needed.

Error mapping:

| message | fix |
| --- | --- |
| `the gateway is running` | `cmd /c app\stop.cmd`, then rerun |
| `the tunnel Address is a /64` | use the routed `/56` address from the tunnel page (step 2.5) |
| `no valid PrivateKey` / `no [Peer] section` | the wrong file was downloaded; download the WireGuard config again |
| `no traffic came back (curl exit N)` | the tunnel handshake did not carry the test fetch. Confirm the tunnel is enabled in the Route64 manager and the file is current, then rerun. The check runs through an IPv4 loopback proxy (`curl exit 7` means it could not reach the local proxy; `28` means it timed out), so the PC does not need its own IPv6. Rerun with `set SETUP_VERBOSE=1` before the command to see channel-manager logs. |
| `traffic left through … instead of the tunnel prefix` | the file is for a different tunnel; recreate and rerun |
| `a different tunnel is already configured` | `--force` to replace a tunnel the owner deliberately changed |

Repeat the baseline request from step 1 to prove the same answer now goes through a channel.

## 4. Start and verify the finished install

1. `cmd /c start.cmd /bg`.
2. `curl -s http://127.0.0.1:8095/ready` → `"ready":true` **and** `"available"` above zero.
3. With the local key from the dashboard or `app/config.json`:

```bat
curl -s -H "authorization: Bearer oc-engine" http://127.0.0.1:8095/health
```

Require `"channels":{"online":true…` and `"catalog":{"ok":true…`, and `"executableVersion"` not null.

4. Send the baseline request once more and confirm `channels.used` grew in `/health`. That is the end-to-end proof: the turn actually left through a managed channel.
5. Optional fidelity check — one tool round-trip. Send a request with one function, expect `finish_reason":"tool_calls"`, then resend with the assistant message plus a `tool` message carrying the result; expect `200` and real text.
6. Multi-lane check. `app\data\route64\wireproxy.exe --version` must print `1.1.3+lanes.1` (the gateway installs the bundled build itself on start; if it cannot, rerun `setup-route64.cmd`). Then open three lanes and send three requests at the same time:

```bat
curl -s -X POST -H "authorization: Bearer oc-engine" -H "content-type: application/json" -d "{\"active\":3}" http://127.0.0.1:8095/admin/channels/active
```

   Require `{"ok":true,"active":3,"open":[…three ids…]}`. After the parallel requests, `/health` must show `channels.active` with three ids, `channels.gate.state` `open`, and `calls` above zero on more than one of those rows. Set the number back to what the owner wants (default 1).

## Several channels at once (how it works)

- Route64 routes the whole `/56` to the owner's one WireGuard identity. The bundled `app/tools/wireproxy.exe` is wireproxy 1.1.3 with a small change (`app/tools/wireproxy-lanes/`): one tunnel holds one address per `/64` lane and dials each connection from the lane named in its `Wireproxy-Source` header. No Route64 setting, key or tunnel file changes, and no second identity is needed. Never run a second tunnel with the same key.
- `ACTIVE CHANNELS` (1–50, default 1) is the number of lanes open at once. The owner changes it on TODAY with `[ - ]` / `[ + ]` or `[` / `]`; it is saved as `activeChannels` in `app/data/settings.json`. Suggest raising it (for example to 5) before running many agents at once.
- Each conversation stays on one lane, tool continuations included; new conversations go to the least loaded lane. A lane that has not served yet admits one turn first; three fresh lanes refused in a row pause new lanes for 15 minutes (`429 channels_cooling`, cleared by `POST /admin/lane-reset`). A limited lane is replaced without restarting the tunnel.
- Up to 5 turns run per active channel (`channels.perChannel`), so the running limit is active channels × 5; the rest queue. Each running turn is one OpenCode process (~340 MB); there is no per-minute start cap with channels on, and the optional `minFreeMemMB` guard is off by default. Do not suggest more active channels than the PC can hold (about 4–5 on a 16 GB PC). `supervisor.js` restarts the gateway after an unexpected exit and logs the exit code in `app/data/adapter.log`; `stop.cmd` and the power button are never undone.
- Rebuilding the binary needs portable Go and is documented in `app/tools/wireproxy-lanes/README.md`. An agent does not need it for a normal install.

## Web search (gateway side)

Every model gets a `gateway_web_search` tool. The gateway runs the search itself through Exa's public MCP endpoint (`https://mcp.exa.ai/mcp`, no key), so search works in any client app, not only ZCode. A model may search up to 5 times per client turn; after that the tool is removed and the model must answer.

Config in `config.local.json`: `"webSearch": { "enabled": true, "perTurn": 5 }`. Set `enabled` to `false` to turn it off.

ZCode's own WebSearch tool still fails with these models, because it is provider-native and only works with Anthropic-kind providers. Models use `gateway_web_search` instead. WebFetch works as before.

## 5. Hand back to the owner

1. Tell the owner: base URL `http://127.0.0.1:8095/v1`, the key shown in the dashboard, and that `start.cmd` opens it.
2. Explain honestly: free limits are per address and can still run low; the gateway then moves to another channel (up to three retries before output), shows the wait on the `CHANNELS` page, and never replays a turn that already produced text or a tool call.
3. Delete `%TEMP%\route64.conf` after a successful verification. The key stays in `app/data/route64/template.conf`.
4. `Q` closes the dashboard only; `stop.cmd` stops the gateway and tunnel.

## Updates

1. `cmd /c app\stop.cmd`.
2. `cmd /c update.cmd` from the root. It refuses tracked local edits, pulls fast-forward only, keeps `app/data/` including the tunnel and channel ledger.
3. Start again and re-run the step 4 checks. Tunnel files never need to be recreated after an update.

## What not to claim

- Do not say the free limit is unlimited, or that every listed model works for every account.
- Do not say Route64 is running if the traffic check failed.
- Do not say `agent-setup.md` replaces owner consent for installs or for enabling a tunnel.
