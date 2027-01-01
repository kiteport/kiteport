# Kiteport

![Kiteport: three kites, each at its own cloud, tied by their strings to one harbour light](docs/assets/hero.svg)

**Every thread gets its own machine in the cloud.**

A Claude Code Cloud environment for [T3 Code](https://github.com/pingdotgg/t3code) — every thread
gets its own cloud VM. `npx kiteport up`.

[![npm](https://img.shields.io/npm/v/kiteport?label=npm&color=cb3837)](https://www.npmjs.com/package/kiteport)
[![CI](https://github.com/kiteport/kiteport/actions/workflows/kiteport-ci.yml/badge.svg)](https://github.com/kiteport/kiteport/actions/workflows/kiteport-ci.yml)
[![license: GPL-3.0](https://img.shields.io/badge/license-GPL--3.0-blue.svg)](LICENSE)
[![unofficial](https://img.shields.io/badge/unofficial-not%20affiliated%20with%20T3%20Tools%20or%20Anthropic-orange.svg)](#disclaimer--risks)

> [!WARNING]
> **Unofficial project — not affiliated with T3 Tools, Inc. or Anthropic.** Kiteport talks to
> Anthropic's internal, undocumented Claude APIs using your own account by emulating what the
> official clients send. Those APIs can change at any time and may break Kiteport. Accessing them
> this way may carry a small risk to your account (rate limits, temporary blocks, or in theory a
> ban); it is meant for advanced users, ideally with a spare account. Use at your own risk; the
> authors accept no responsibility for limited or banned accounts or lost data.

## Quickstart

```sh
npx kiteport up     # one-time: log in to claude.ai in the browser window if asked, pick a cloud
                    # environment and who can connect, install the background service
npx kiteport pair   # print the pairing link / QR (also printed at the end of `up`)
```

Then open the pairing link (or **T3 Code → Settings → Environments → Add environment**, paste the
URL + code) → a **Kiteport** environment appears with **Claude Code** ready → start a thread → it
runs in its own Claude Code cloud VM.

On this machine Kiteport listens on **port 3774** and keeps everything in **`~/.kiteport`**, so it
can run next to a real T3 Code server (`t3`). `t3` is _not_ required.

> **Project status (2026-12-24):** early days. Version `1.0.0` starts Kiteport's own numbering,
> separate from T3 Code's (this build is based on T3 Code 0.1.18); it is not a promise of stability.
> Pairing, threads and the background service work and have been checked with the real T3 Code
> desktop app. Use `kiteport update` to update.

> **Tip: let T3 Code pick Kiteport.** If you turn on **Settings → Environments → Load balancing**,
> set Kiteport to **Prefer** and your own machine to **Less often**. Kiteport then wins against an
> idle machine with up to 15 cores, and your computer stays free. T3 Code picks a machine that is
> often offline only when no other can take the thread, so run Kiteport on one that stays on. The
> CPU, memory and disk that T3 Code shows for Kiteport are the size of the fresh cloud VM each new
> thread gets (4 vCPU, 16 GB, 60 GB), not live usage.

## How it works

Kiteport is an independent **T3 Code environment**: it speaks the native T3 environment protocol
(HTTP + WebSocket RPC, pairing, orchestration v2), so the T3 Code desktop, web and mobile apps treat
it like any other environment. Inside, the built-in Claude Code provider is replaced by a **Claude
Cloud driver**: each thread maps to a Claude Code cloud session on a fresh Anthropic VM, and keeps a
local T3 worktree for diffs, checkpoints and PRs, which is fast-forwarded to the commits the VM
pushed when a turn ends.

```text
┌───────────────┐   T3 environment protocol    ┌──────────────────────────┐   Claude Cloud API   ┌─────────────────────┐
│ T3 Code app   │ ◄──────────────────────────► │ kiteport :3774           │ ◄──────────────────► │ Claude Code cloud   │
│ (desktop/web/ │   pairing, RPC, streams      │ ClaudeCloudDriver        │   sessions, events   │ VM per thread       │
│  mobile)      │                              │ local T3 worktree        │                      │ (Anthropic-managed) │
└───────────────┘                              └──────────────────────────┘                      └─────────────────────┘
```

See [docs/architecture.md](docs/architecture.md) for the full picture.

## Requirements

- **Node.js ≥ 22.16** for the npm launcher (`npx kiteport` downloads the prebuilt binary); running
  the server from a source checkout needs Node 26 (`package.json` pins 26.14). macOS or Linux
  (Windows best effort).
- A **claude.ai account with Claude Code cloud sessions enabled** (Pro, Max, Ultra, Team or
  Enterprise seat).
- A **GitHub repository** the Claude GitHub App can reach — or a GitHub token connected with
  `/web-setup` on claude.ai/code. Local repos without a GitHub remote get an empty cloud workspace
  (bundle upload is planned).
- The `t3` CLI is **not** required.

## Commands

| Command                                                        | What it does                                                                                                                                                                                                                                     |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `kiteport up`                                                  | Setup, also to change it later: login, cloud environment, T3 Connect/local network, service install, pairing link + QR. `--yes` asks nothing; `--environment <id>`, `--lan`, `--connect` and `--no-…` skip a question; `--port`, `--no-browser`. |
| `kiteport pair`                                                | Mint a fresh one-time pairing code on the running server and print URL + `t3code://pair` app link + QR.                                                                                                                                          |
| `kiteport serve`                                               | Run the environment server in the foreground (default command when no subcommand). `--port`, `--base-dir`, `--lan`.                                                                                                                              |
| `kiteport login` / `kiteport logout`                           | Browser login + Claude API authorization / clear the browser login, OAuth grant and environment pick.                                                                                                                                            |
| `kiteport status`                                              | Login/account, selected cloud environment, transport profile, port/service/version, request stats. `--json`, `--api-stats`.                                                                                                                      |
| `kiteport doctor`                                              | Checks login, API reachability, stored cloud environment, service, server, real T3 on 3773, state DB, and prints the disclaimer.                                                                                                                 |
| `kiteport service install\|status\|restart\|uninstall\|update` | Manage the background service (`dev.kiteport.server` on macOS, `kiteport.service` on Linux, `Kiteport` task on Windows).                                                                                                                         |
| `kiteport update`                                              | Update the Kiteport runtime to the latest published release and restart the service.                                                                                                                                                             |
| `kiteport probe`                                               | Protocol capture / smoke test: run one tiny cloud session and print the transcript and request counts.                                                                                                                                           |
| `kiteport cleanup`                                             | Archive test sessions created by Kiteport.                                                                                                                                                                                                       |
| `kiteport uninstall`                                           | Remove the service, launchers and runtime versions; keeps `~/.kiteport/userdata` (projects, threads, settings).                                                                                                                                  |

## What works / known limits

Honest status for each T3 Code capability. This table is updated as features land.

| Capability                                 | Status        | Notes                                                                                                                                                                                         |
| ------------------------------------------ | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add environment / pairing / QR             | works         | Pairing URL + code, `t3code://pair` deep link, QR; localhost + LAN; T3 Connect (needs a release after 1.1.2)                                                                                  |
| Environment descriptor / coexistence       | works         | Label `Kiteport · a VM per thread`, protocol v2, stable environment ID, port 3774 next to real T3 on 3773                                                                                     |
| Provider snapshot: Claude Code ready       | works         | `claudeAgent` driver is the only provider; shows login e-mail and plan; no local Claude Code install needed                                                                                   |
| New thread                                 | works         | Creates a fresh Claude Code cloud session (new VM) per thread                                                                                                                                 |
| Settle, archive and delete                 | works         | Each archives the thread's cloud session in Claude, never deletes it; un-settling, pinning, messaging or unarchiving the thread unarchives the session                                        |
| Streaming transcript (text/thinking/tools) | works         | Cloud `stream-json` events mapped by T3's Claude adapter; live `/events/stream` SSE with cursor-based polling fallback                                                                        |
| Tool calls & results                       | works         | Verified with Bash; tool calls and results appear in the transcript                                                                                                                           |
| MCP tools / callbacks                      | partial       | Cloud-provided MCP tools run in turns and `mcp_status` works; cloud API rejects direct `mcp_call` (`direct_execution_not_accepted`), so dynamic callbacks / MCP Apps actions are declared off |
| Approvals / questions                      | works         | Worker `control_request` (incl. `AskUserQuestion`) → T3 card → `control_response` (verified live at API level)                                                                                |
| Stop                                       | works         | Cloud `interrupt` control request (stops a running turn in ~1.5 s)                                                                                                                            |
| Steer / queued messages                    | works         | Messages sent while running queue into the turn                                                                                                                                               |
| Models                                     | works         | Bundled Claude model list; model chosen at session start                                                                                                                                      |
| Effort / permission modes                  | partial       | Sent to the cloud session as control requests; effect depends on the cloud worker                                                                                                             |
| Diffs / changed files                      | works         | Commits the VM pushes appear in the local worktree and in the turn's diff; needs the Claude GitHub App on the repository, and a worktree with local changes is left alone                     |
| Checkpoints / restore                      | partial       | Local git checkpoints work; conversation rollback is declared off                                                                                                                             |
| Pull request from T3                       | works         | From the thread's branch; title and body come from its commits                                                                                                                                |
| Subagents                                  | partial       | Cloud subagents appear as T3 child threads with prompt, tool calls and result; launch/model lookups read stored cloud events (no local transcript effort/workflow fields)                     |
| Machine load (CPU, memory, disk)           | partial       | Shows the size of a fresh cloud VM, not this machine's load or the VM's live usage                                                                                                            |
| Terminal                                   | partial       | Runs on the host machine, not inside the cloud VM                                                                                                                                             |
| Preview                                    | partial       | Host-local preview; cloud VM dev servers are not reachable                                                                                                                                    |
| Import existing cloud sessions             | works         | `kiteport import [session-id] [--project …]` imports a cloud session with its transcript, links it in SQLite and continues the same cloud session; idempotent                                 |
| Usage limits                               | works         | 5-hour/weekly windows from cached cloud `rate_limit_event` data; TTL-cached metadata refresh; unavailable until observed                                                                      |
| Open in Claude                             | works         | Session URL (`https://claude.ai/code/session_<id>` / returned `session_url`)                                                                                                                  |
| T3-triggered self-update                   | works in code | `npmReleaseLookup` + launcher self-update rewired to npm `kiteport` / `kiteport/kiteport` releases; needs a published release to test end-to-end                                              |

## Running next to a real T3 Code server

|                   | T3 Code (`t3`) | Kiteport                                                |
| ----------------- | -------------- | ------------------------------------------------------- |
| Default port      | 3773           | **3774**                                                |
| Home              | `~/.t3`        | **`~/.kiteport`**                                       |
| Service           | `t3` service   | `dev.kiteport.server` / `kiteport.service` / `Kiteport` |
| Env vars          | `T3CODE_*`     | **`KITEPORT_*`**                                        |
| Environment label | machine name   | **Kiteport · a VM per thread**                          |

Kiteport keeps its state in `~/.kiteport`, never shells out to `t3`, and ignores inherited `T3CODE_*`
variables for its own defaults. Both servers appear in the T3 Code app as separate environments.

## Configuration

| Variable                       | Default                      | Meaning                                                  |
| ------------------------------ | ---------------------------- | -------------------------------------------------------- |
| `KITEPORT_PORT`                | `3774`                       | HTTP/WS port (also `--port`)                             |
| `KITEPORT_HOME`                | `~/.kiteport`                | State, browser profile, logs, caches (also `--base-dir`) |
| `KITEPORT_HOST`                | `127.0.0.1`                  | Bind address                                             |
| `KITEPORT_LAN`                 | `0`                          | `1` listens on the LAN (`--lan`)                         |
| `KITEPORT_LABEL`               | `Kiteport · a VM per thread` | Environment label shown in the app                       |
| `KITEPORT_ENVIRONMENT_ID`      | stored pick / first active   | Cloud environment (`env_…`) used for new sessions        |
| `KITEPORT_MODEL`               | `claude-sonnet-5-5`          | Default cloud model when T3 does not supply one          |
| `KITEPORT_TRANSPORT`           | `auto`                       | `auto` (`cli-oauth`), `ios`, `android`, `cli-oauth`      |
| `KITEPORT_POLL_PROFILE`        | `polite`                     | `polite`, `balanced`, `fast` — latency vs. quietness     |
| `KITEPORT_SESSION_SCOPE`       | `shared`                     | `owned`: no requests for idle threads, refresh on use    |
| `KITEPORT_BROWSER_CHANNEL`     | auto                         | `chrome`, `chromium`, … for the login profile            |
| `KITEPORT_CHROMIUM_PATH`       | —                            | Explicit Chromium executable for the login profile       |
| `KITEPORT_RELEASE_BASE_URL`    | GitHub Releases              | Override the release download base (tests)               |
| `KITEPORT_CLAUDE_ACCESS_TOKEN` | —                            | Optional override for the Claude bearer (never logged)   |
| `KITEPORT_CLAUDE_ORG_UUID`     | —                            | Org UUID paired with the token override                  |
| `KITEPORT_LOG_LEVEL`           | `info`                       | Server log level                                         |

- **Browser profile:** `~/.kiteport/browser` (persistent; holds the claude.ai login and Cloudflare
  clearance). Never committed, never logged. `kiteport login` completes Claude Code's OAuth
  authorization in that browser session and stores the browser-derived token grant at
  `~/.kiteport/oauth.json` (0600, refreshed on use). Precedence: `KITEPORT_CLAUDE_ACCESS_TOKEN` env
  override, then a valid Claude Code CLI login (keychain on macOS /
  `~/.claude/.credentials.json`), then the browser-derived grant.
- **Cloud environment picker:** `kiteport up` lists your Claude cloud environments; change later
  with `kiteport up --environment <env_id>` or `KITEPORT_ENVIRONMENT_ID`.
- **Poll budget profiles:** see [docs/api-etiquette.md](docs/api-etiquette.md). Default is
  `polite`; budget targets are no T3 clients → ~0 requests, clients idle → ≤ 1–2 req/min, viewing an
  idle thread ≤ ~12 req/min, viewing a running thread ≤ ~40 req/min. In this build the viewed
  thread prefers the per-session event SSE with adaptive polling fallback, and the pause coordinator
  stops Anthropic traffic at zero connected T3 clients; account-wide watch/list polling is still a
  client capability.
- **Usage analytics:** off by default. Kiteport inherits T3 Code's usage events, which go to T3 Tools
  (`ingest.t3.codes`), and sends them only if you raise the level of this server in T3 Code or set
  `T3CODE_TELEMETRY_ENABLED=true`. They cover things like provider, model, outcome and token counts,
  not prompts or file contents
  ([details](docs/user/telemetry.md)).
- **T3 Connect / LAN:** `kiteport up` asks which of the two to allow; with neither, only this machine can
  connect. LAN pairing works without any relay. T3 Connect links the environment to your T3 account
  through T3's relay, so your other devices list it without a pairing code. Releases up to 1.1.2 were
  built without it
  ([details and limits](docs/operations.md#t3-connect)).

## Troubleshooting / FAQ

**Not logged in / login expired.** Run `kiteport login`; a browser window opens on
<https://claude.ai/code>, then Kiteport authorizes Claude API access in the same browser session
(approve the consent screen if prompted). Kiteport also reuses an existing Claude Code CLI login
(`claude` / `claude auth login`) when present. `kiteport status` and `kiteport doctor` show login
state, source and expiry.

**A Cloudflare challenge appears.** Complete it in the window; the persistent profile keeps the
clearance cookie. If it loops, delete `~/.kiteport/browser` and run `kiteport login` again.

**No cloud environments listed.** Make sure Claude Code cloud sessions are enabled for your
account/seat on <https://claude.ai/code>, then rerun `kiteport up`.

**My repository is not visible to cloud sessions.** Install the Claude GitHub App on the repo, or
connect a GitHub token with `/web-setup` on claude.ai/code.

**The VM was reclaimed.** Cloud VMs pause when idle and can be reclaimed; unpushed files are lost.
Only commits the Claude GitHub App can push reach GitHub and your local worktree.

**A turn's commits are missing from the diff.** Kiteport only updates a worktree that has no local
changes and no commits of its own. Commit, stash or remove yours; the next turn brings the cloud
commits in. The server log says why a sync was skipped.

**429 / rate limited.** Kiteport backs off and honours `Retry-After`. Check `kiteport doctor` and
`kiteport status --api-stats`; switch `KITEPORT_POLL_PROFILE=polite` if you changed it.

**Update stuck.** Run `kiteport update` from a terminal, then `kiteport service restart`.

**Reset.** `kiteport logout` clears the browser login, browser-derived OAuth grant and environment
pick; delete `~/.kiteport/browser` to reset the browser profile; delete `~/.kiteport` to start
completely fresh.

**Logs.** `~/.kiteport/userdata/logs/` (`server.log`, `boot-service.log`). Request stats:
`kiteport status --api-stats`.

## Disclaimer & risks

Kiteport is **unofficial** and **not affiliated with T3 Tools, Inc. or Anthropic**. It talks to
Anthropic's internal, undocumented Claude APIs using your own account by emulating what the official
clients send. Those APIs can change at any time and may break Kiteport. Accessing them this way may
carry a small risk to your account (rate limits, temporary blocks, or in theory a ban); it is meant
for advanced users, ideally with a spare account. Use at your own risk; the authors accept no
responsibility for limited or banned accounts or lost data. Never share your Claude credentials or
session tokens with anyone, and do not run a hosted Kiteport that intermediates other people's
credentials.

## License & attribution

- **Kiteport** is licensed under **GPL-3.0** (see [LICENSE](LICENSE)).
- Based in part on **T3 Code** source code (MIT) — <https://github.com/pingdotgg/t3code>; the upstream
  MIT notice is preserved in [LICENSE-t3code](LICENSE-t3code). Kiteport is an independent project,
  not a T3 Tools product; "T3 Code" is used only to describe compatibility.
- Claude and Anthropic are trademarks of Anthropic, PBC. Kiteport is not affiliated with, endorsed
  by, or sponsored by Anthropic.
