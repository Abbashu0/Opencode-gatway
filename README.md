# OpenCode Gateway

A Windows local OpenAI-compatible Chat Completions gateway backed by a local OpenCode CLI, with a terminal dashboard for usage, models and Route64 channels. The program lives in `app/`; your own data lives in `app/data/` and is never committed.

## Install

Windows x64, Git and internet access. From the repository root:

```bat
start.cmd
```

The first run installs what is missing (Node.js, OpenCode CLI, dashboard packages, Bun) and starts the gateway. The dashboard shows the base URL `http://127.0.0.1:8095/v1` and the local API key. Point an OpenAI Chat Completions client at them and pick a model from `/v1/models`.

`Q` closes the dashboard only. `stop.cmd` stops the gateway.

Click `[⏻ ]` at the top right, or press `O`, to stop or start the gateway while leaving the dashboard open. Tab names highlight on hover. TODAY and CHANNELS show a countdown to the next 00:00 UTC day rollover; this is not a promise that every provider limit resets then, so check each channel's recorded retry time.

## Route64 channels (optional)

Channels give every request its own IPv6 source address inside your own Route64 `/56`, which spreads the free limit instead of burning one address. It needs your own free Route64 account and one WireGuard tunnel. Setup is one command once you have the tunnel's configuration file:

```bat
setup-route64.cmd "C:\path\to\route64.conf"
```

The tool copies the key into `app/data/route64` (git-ignored), starts the tunnel, fetches a page through it to prove it works, and only then enables channels in `app/data/settings.json`. `stop.cmd` stops the gateway and its tunnel. The dashboard's `C` page shows channel usage and limits. `setup-route64.cmd --check` shows what is installed and `--disable` goes back to the direct connection.

The TODAY progress bar shows the fraction of configured channels currently marked limited. An active channel does not increase it unless it is marked limited. The remaining count is **not marked limited**, not a guarantee of available quota: untried channels and usage outside the gateway are not verified.

The dashboard's EST. USD is a comparison against the dated paid reference in
`app/lib/reference-pricing.json`, not the free OpenCode charge. Each rate
names its source; stealth models and models without a verified reference remain
unpriced. Past saved estimates are not retroactively recalculated.

The full ordered procedure, including creating the tunnel, is in [agent-setup.md](agent-setup.md) — written so a coding agent can drive it while you only sign in.

## Updates

Finish active work, run `stop.cmd`, then `update.cmd`. It refuses local tracked changes and does a fast-forward-only pull; `app/data/` is preserved. The next start re-checks dependencies.

## Compatibility

Chat Completions, native tool calls, streaming and image input on models marked as supporting it. DeepSeek V4.1 Flash was verified with image input and screenshot tool results; other vision declarations are catalogue metadata. `/v1/responses`, audio and video are not supported. Free-model limits and provider behaviour can change.

The declared context/output limits and text/image capability for Seaglass Alpha,
Tidepool Alpha, SubQ Savant 1.4 and Tinsel Alpha reflect OpenCode's published
model data, cross-checked with the detailed models.dev catalogue on 2026-12-06.
Their tool support is catalogue-declared; these four individual tool/image
paths and maximum limits have not been independently live-tested here. OpenCode
also lists PDF/audio/video for some of these models, but this gateway does not
support those inputs. Catalogue limits are not a guarantee of available quota.
Sources: [Seaglass](https://opencode.ai/data/unknown/seaglass-alpha),
[Tidepool](https://opencode.ai/data/unknown/tidepool-alpha),
[SubQ](https://opencode.ai/data/subquadratic/subq-savant-1-4),
[Tinsel](https://opencode.ai/data/unknown/tinsel-alpha), and
[models.dev](https://models.dev/api.json).

On a 32k-output model a requested `max` reasoning effort can spend the whole answer budget thinking, so three truncated turns end the turn with `output-limit`. Models with `variantCap: "high"` run `high` when the client asks for `max`; every other effort passes through, `/v1/models` reports `reasoning_variant_cap`, and each clamp is logged.

## Privacy

`app/data/` holds usage statistics, the channel ledger and the tunnel key. It is excluded from Git. Daily usage counters and channel starts/turns roll over at **00:00 UTC** (03:00 in Baghdad), so the dashboard, the ledger and the provider quota reset together. The gateway binds `127.0.0.1` only; the key is a local convenience, not a network secret.
