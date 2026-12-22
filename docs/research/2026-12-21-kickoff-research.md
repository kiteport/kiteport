> **Historical artifact (2026-12-21).** These are the original research notes given to the first build session. The living docs — [README](../README.md), [docs/architecture.md](../architecture.md), [docs/decisions/](../decisions/) — are the source of truth as the project evolves.

# Research notes — `kiteport` (project name chosen by the naming council)

An alternate **T3 Code server ("Environment")** that hosts **Claude Code Cloud** sessions instead of
local agent CLIs. Research done 2026-12-21 before kickoff. Everything here is a snapshot and must be
re-verified by the implementing session.

Local clone of upstream used for this research:
`/Users/mac-agent-02/.t3/scratch/2026-12-21-i-want-to-create-a-3f47aac7/repo-research/t3code`
(`pingdotgg/t3code` @ `e6cb4d2b65827c6501f672e31905e6acb7667c6a`, 2026-12-21 10:12 PST; npm `t3` latest
`0.1.17`, nightly `0.1.18-nightly.20261221.6574`).

---

## 0. TL;DR / recommendation

- **Primary architecture — upstream fork with a Claude Cloud provider driver.** Fork
  `pingdotgg/t3code`, pin it to a stable release tag, keep the whole server (all ~280 WS RPCs, HTTP
  auth/pairing, orchestration v2, SQLite state, worktrees, checkpoints), register a new
  `ClaudeCloudDriver` (reusing the existing `claudeAgent` driver kind so the app renders "Claude
  Code" natively) whose adapter talks to Claude Code Cloud, repoint the update RPCs
  (`server.getNpmRelease`, `server.updateServer*`) at our own npm package, change defaults (port
  3774, home `~/.kiteport`, env label), keep the fork diff small, and sync with upstream via a
  scheduled agent.
- **Spike / fallback — `claude` CLI shim under the stock `t3` server.** T3's Claude adapter spawns
  `claude` through `@anthropic-ai/claude-agent-sdk` with `pathToClaudeCodeExecutable`. A shim that
  speaks the Agent SDK stream-json stdio protocol (which is the same shape as Claude Cloud's
  `stream-json` event payloads) while running turns in the cloud would work with the _unmodified_
  official server (including official auto-update). Good for learning the mapping fast; not the
  product.
- **Claude web side.** claude.ai/code is Cloudflare-protected (curl gets 403) → the login +
  website API path needs a real browser (Playwright persistent Chromium profile with a one-time
  manual login). The Claude Code CLI's OAuth login (macOS keychain) can read sessions/events and
  send follow-ups headlessly; **creating** cloud sessions headlessly is the open R&D problem
  (PTY-driven `claude --cloud`, captured web `POST`, or one-off routines via `POST /v1/code/triggers`).
- **Packaging.** Follow T3's own pattern: small npm launcher package (`npx kiteport up`) that
  downloads per-OS self-contained executables from our GitHub Releases, built by GitHub Actions.
  No code signing / notarization needed for CLI binaries, and no per-OS installers. A pure-JS npm
  package is an alternative but the server has native deps (node-pty, ffi-rs, koffi, onnxruntime, …).

---

## 1. T3 Code findings

### 1.1 Repo & runtime facts

- Monorepo: pnpm workspaces + Vite+ (`vp`), Node 26.14 pinned, pnpm 12.26, Effect 4-based TypeScript.
  MIT, ~107k stars, very active (dozens of commits/day; ~62k PR numbers by Dec 2026).
- `apps/server` (989 non-test `.ts` files, ~1,500 with tests) is the Environment server. Package name
  `t3`; npm `t3@0.1.17` is a **launcher** (`bin/t3.mjs`) that downloads a self-contained executable
  for `darwin-arm64`, `linux-arm64`, `linux-x64`, `win32-arm64`, `win32-x64` from GitHub Releases.
  Server bundle is built with `vp pack` (tsdown); `node apps/server/scripts/cli.ts build-exe` builds
  SEAs (`T3CODE_PACK_EXE_TARGET` for cross targets). `apps/server/vite.config.ts` embeds web client
  assets and native modules.
- Local machine: `t3 v0.1.17` runs on port 3773 (`~/.t3`, SQLite `userdata/statev2.sqlite`,
  `DEFAULT_PORT = 3773` in `apps/server/src/config.ts`, `T3CODE_PORT` / `--port` / `T3CODE_HOME` /
  `--base-dir`). Live descriptor at `http://127.0.0.1:3773/.well-known/t3/environment` returned
  `serverVersion: 0.1.17`, `orchestrationProtocolVersion: 2`, `databaseMigration: 164`,
  `platform: {os: darwin, arch: arm64, machine: laptop}` and a long `capabilities` object.
- Dev: `curl -fsSL https://vite.plus | bash`, `vp i`, `vp run dev` / `dev:server` / `dev:web`;
  checks with `vp run check:changed`; scenario harness exists (`vp run scenarios`). See
  `docs/operations/00_development.md`.

### 1.2 Wire protocol (client ↔ environment)

- **HTTP** (`packages/contracts/src/environmentHttp.ts`, Effect HttpApi):
  - `GET /.well-known/t3/environment` → `ExecutionEnvironmentDescriptor` (environmentId, label,
    platform, serverVersion, orchestrationProtocolVersion=2, databaseMigration, alwaysOn, capabilities).
  - Auth: `GET /api/auth/session`, `POST /api/auth/browser-session`, `POST /oauth/token`,
    `POST /api/auth/websocket-ticket`, `POST /api/auth/websocket-ticket/:use`,
    `POST /api/auth/pairing-token`, `POST /api/auth/pairing-links/revoke`, `/api/auth/clients/revoke*`,
    `/.well-known/oauth-protected-resource[/mcp]`, `/oauth/mcp/*`.
  - Orchestration snapshots over HTTP: `/api/orchestration/shell`, `/api/orchestration/threads/:id`,
    `/transcript`, `/bounded`, `/history`, `/api/projects`, `/api/projects/mutate`,
    `/api/pull-requests/diff`, `/api/preview/open`, voice, connect, peer-link, webhooks…
  - Static web client served at `/` (embedded `dist/client`) — optional when used from desktop app
    but needed for `npx kiteport` "open web app" parity.
- **WebSocket** at `/ws?wsTicket=…&orchestrationProtocol=2&clientCapabilities=…` using Effect RPC.
  `WS_METHODS` in `packages/contracts/src/rpc.ts` has ~281 methods (server config/stream, providers,
  provider auth/install, orchestration v2 commands/streams, projects/files/git, terminal, git
  actions, checkpoints, PRs, scheduled tasks, workflows, MCP, themes, usage, peer links, updates…).
  Every RPC has a scope in `apps/server/src/auth/RpcAuthorization.ts`.
- **Auth model** (`docs/internals/04_environment-auth.md`): environment issues its own scoped
  sessions; pairing codes delegate scopes; DPoP-bound tokens; short-lived WS tickets exchanged over
  authenticated HTTP; per-RPC scope checks. Client "Add environment" dialog accepts a backend host
  URL + pairing code, or a pairing URL `http(s)://host:port/?token=<code>` (also wrapped as
  `t3code://pair?pairingUrl=…` for desktop deep-link / mobile QR).
- **Compatibility**: client checks `orchestrationProtocolVersion` (currently 2) against its own and
  blocks with "update server" otherwise (`packages/client-runtime/src/connection/compatibility.ts`).
  Newer servers are forward-compatible via optional fields/capability flags. Version mismatch UI
  (`apps/web/src/versionSkew.ts`) compares `descriptor.serverVersion` (core semver, prerelease
  stripped) with the client `APP_VERSION`: server behind → "Update available"; pressing Update calls
  `server.updateServer({targetVersion: clientVersion})` only when
  `capabilities.serverSelfUpdate` is set (`boot-service` | `respawn` | `desktop-managed`).
- Direct LAN/localhost is the simple path. T3 Connect is a separate Clerk+Cloudflare relay protocol
  (`docs/internals/06_t3-connect.md`, `infra/relay`, `apps/server/src/cloud/{CloudLink,cloudflared…}`).
  The live official server on this Mac has T3 Connect **enabled** (`t3 status --json`) and upstream
  `.env.example` carries the public production identifiers (`T3CODE_RELAY_URL=https://relay.t3.codes…`,
  Clerk publishable key, CLI OAuth client ID), so a fork that keeps the cloud code can keep T3
  Connect and appear on all of the user's devices automatically. Counts as another "machine" on the
  relay (free tier = 3).

### 1.3 Providers

- `ProviderDriverKind` is an open slug; known kinds: `claudeAgent`, `codex`, `antigravity`,
  `opencode`, `cursor`, `pi`, `kiro`, `fx`, `muse`, ACP registry agents… The client maps
  `claudeAgent` → "Claude Code" branding, Claude icon, setup UI (`apps/web/src/components/chat/ProviderInstanceIcon.tsx`,
  `WelcomePage.tsx`).
- Drivers live in `apps/server/src/provider/Drivers/*` and are registered in
  `apps/server/src/provider/builtInDrivers.ts`. `ClaudeDriver.ts` has
  `driverKind = "claudeAgent"`, `displayName: "Claude"`, `supportsMultipleInstances`, settings
  schema `ClaudeSettings` (binaryPath, homePath, customModels, launchArgs, autoCompact…), usage
  reader, auth (`ClaudeAuth.ts`), model catalog (`ClaudeModelCatalog.ts`).
- A driver's `create()` returns a `ProviderInstance` with a `snapshot` (`ServerProvider` in
  `packages/contracts/src/server.ts`: instanceId, driver, displayName, accentColor, iconUrl,
  enabled, installed, version, status `ready|warning|error|disabled`, auth
  `{status: authenticated|unauthenticated|unknown, type, label, email}`, models[], subProviders,
  capabilities like `supportsConversationRollback`, `showInteractionModeToggle`, `setup`,
  `nativeSessions`, usageLimits, …) and a `ProviderAdapter` (`packages/provider-core/src/server/ProviderAdapter.ts`,
  1,127 lines: open/close session, turn, steer, interrupt, runtime requests/approvals, resume,
  rollback, fork, snapshot read, event stream of `ProviderAdapterEvent`s).
- Orchestration v2 (`apps/server/src/orchestration-v2/`) is provider-agnostic: durable event log,
  EffectWorker outbox, checkpoint capture (hidden git refs in the local worktree), thread
  settlement, subagents as child threads. `Adapters/ClaudeAdapter.ts` (~1,600+ lines) maps Claude
  Agent SDK `SDKMessage`s into adapter events — **the Claude Cloud `stream-json` payloads are the
  same family**, so this mapping can be reused/adapted.
- Docs: `docs/internals/03_providers.md` (honest capabilities: declare only what the provider
  supports; no fake permission modes), `docs/internals/adding-a-provider.md`.

### 1.4 Update mechanism (auto-update triggered by T3 Code)

- RPCs: `server.getNpmRelease({spec: "latest"|"nightly"|"x.y.z"})`,
  `server.updateServer({targetVersion, channel?, targetDatabaseMigration?, stageOnly?})` →
  `ServerSelfUpdateResult {targetVersion, method, updateId?, desktopUpdateToken?}`,
  `server.updateServerWithProgress` (stream of `{type:"progress", stage:"downloading"|"installing"}`
  then `{type:"complete", result}` — used when `capabilities.serverSelfUpdateProgress === true`),
  `server.commitDesktopUpdate`.
- Official implementations: `apps/server/src/cloud/npmRelease.ts` (queries npm registry for `t3@spec`,
  or `npm view t3@spec version t3code`), `apps/server/src/cloud/selfUpdate.ts` (only offers update
  when launched by T3's launcher `managed` → `boot-service`, or desktop → `desktop-managed`; stages a
  new runtime under the base dir, preflights, swaps, restarts through the launcher).
- Client side: desktop/app versions drive "Update everything", track switch dialogs, and env rows
  (`apps/web/src/components/sidebar/useUpdateEverything.ts`, `state/npmRelease.ts`,
  `connection/outdatedHostUpdate.ts`). Only servers advertising `capabilities.npmReleaseLookup: true`
  are queried (`ServerEnvironment.ts` sets it true).
- Implication for the emulator: advertise `serverSelfUpdate: "respawn"` or `"boot-service"` and
  `npmReleaseLookup: true`, make `getNpmRelease` answer from **our** npm package, make
  `updateServer` install our next release and restart, and pick a version scheme that makes the
  client's `serverVersion < APP_VERSION` comparison meaningful (e.g. version releases with the
  upstream T3 base version, or a scheme that never looks "behind").

### 1.5 Fork-relevant conventions

- Env label can be set per environment (`t3 environment name "…"`), stored in settings; default
  label for a fork should be e.g. `Claude Cloud`.
- T3 `TRADEMARK.md`: forks must use their own branding, be clearly unofficial, not use T3
  logos/wordmarks or adopt "T3 Code" as the project name/domain; factual attribution is fine.
- Existing Claude-cloud attempts in T3: PR #30009 (closed, not merged — "launch Claude cloud tasks
  and send follow-ups" by running `claude --cloud` / `claude -p --cloud` in a T3 terminal), PR
  #17837 (closed — Codex Cloud under "Run on" via a `provider-cloud` wrapper; useful design notes on
  cloud runs, environment pickers, `capabilitiesFor`), issue #15644 (closed as not planned; lots of
  user desire for first-class cloud sessions, including "cloud environment next to local/remote
  servers" and transcript/completion wake).

---

## 2. Claude Code Web / Cloud findings

### 2.1 Product model (official docs, Dec 2026)

- Docs: <https://code.claude.com/docs/en/claude-code-on-the-web>,
  <https://code.claude.com/docs/en/cloud-environments>, <https://code.claude.com/docs/en/web-quickstart>.
- A **cloud session** runs Claude Code on an Anthropic-managed VM (≈4 vCPU / 16 GB / 30 GB disk).
  The VM clones a GitHub repo at a branch (needs Claude GitHub App installed, or a GitHub token
  connected via `/web-setup`), or uploads a local repo bundle from the CLI (`CCR_FORCE_BUNDLE=1`,
  <100 MB, certain layout limits). VM pauses when idle; may be reclaimed → reopening restores
  conversation and provisions a fresh VM (files not pushed are lost).
- **Cloud environments** (`env_…`, `config.type = cloud`): network access level (None / Limited +
  allowed domains / Full), env vars (`.env` text), setup script (root, ~5 min cache), network
  secrets (proxy-injected). Selected per session in the web UI, or CLI default via `/remote-env`
  → `remote.defaultEnvironmentId` in Claude settings. Self-hosted environments (`ccpool_…`) exist
  too. Sessions from the CLI use `--environment` only for self-hosted ids.
- Surfaces: claude.ai/code (web), Claude mobile/desktop apps, `claude --cloud "<task>"` (terminal,
  interactive only; clones current directory's GitHub remote at current branch, or bundle),
  `claude -p "<msg>" --cloud <session-id>` (queue a follow-up, headless; `--output-format json` →
  `{ok, session_id, url}`), `claude --teleport <id>` (pull a cloud session + its pushed branch into
  a local checkout), cloud scheduled tasks / routines.
- Session IDs: `session_<24 chars>` (web URL `https://claude.ai/code/session_<id>`, `--cloud`,
  `--teleport`) and `cse_<same 24 chars>` (API spelling); both resolve. Event payloads also carry
  an internal `session_id` UUID (the CLI session inside the VM).
- Web UI features: sidebar sessions, session page with activity panel / Changes card (diff vs base
  branch, PR creation), permission mode dropdown (Accept edits / Plan / Auto…), model & effort
  pickers, `/` commands, queued messages with take-back, archive/unarchive/delete, share, plugins
  suggestions, subagents, "Open in → Terminal (copy command)".
- **Terms caution**: Anthropic's legal page says developers may not collect, store, or intermediate
  Claude.ai credentials or session tokens (agent-archive marked its API-based capture "blocked on
  terms"). Note as a risk; don't log/store tokens, don't publish them.

### 2.2 Auth

- **CLI OAuth login (claude.ai account, not API key)**: macOS keychain generic password service
  `Claude Code-credentials`, account `$USER`; elsewhere `~/.claude/.credentials.json`. JSON:
  `claudeAiOauth.{accessToken, refreshToken, expiresAt, refreshTokenExpiresAt, scopes,
  subscriptionType}`. Org UUID: `~/.claude.json` → `oauthAccount.organizationUuid` (also
  `x-organization-uuid` header). Refresh: `POST https://platform.claude.com/v1/oauth/token`
  (rotates the refresh token → don't race the CLI; or trigger the CLI to refresh itself). Setup
  tokens (`sk-ant-oat01-…`, scope `user:inference` only) do **not** work
  (`oauth_scope_insufficient`); a full login is needed (scope `user:sessions:claude_code` among
  others). Installed CLI on this Mac: **v2.1.353** (`~/.local/share/claude/versions/2.1.353`),
  supports `--cloud`, `--environment`, `--teleport`.
- **Website session cookie**: `sessionKey=sk-ant-sid…` on `claude.ai` (plus Cloudflare cookies
  like `cf_clearance`). `claude.ai/code` answers **403** to plain curl from this machine → browser
  context required for website endpoints; `api.anthropic.com` is reachable directly.
- Account switching / multiple orgs is an open question (headers carry one org UUID).

### 2.3 Endpoints observed by the community (all private/undocumented — verify live)

Base `https://api.anthropic.com`, headers `Authorization: Bearer <oauth>`, `anthropic-version:
2023-06-01`, optional `anthropic-beta: ccr-byoc-2025-07-29`, `x-organization-uuid: <org>`,
`anthropic-client-platform: web_claude_ai` (this header matters: messages posted without a
human-platform value can be treated as "peer" messages by workers), `User-Agent: claude-code/…`.

| Purpose                              | Call                                                                                                                                                                                                                                                                                       | Notes / source                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| List cloud + bridge sessions         | `GET /v1/code/sessions?statuses=active&limit=100&cursor=…` → `{data, next_cursor, resume_token}`                                                                                                                                                                                           | filter `environment_kind == "anthropic_cloud"`; `statuses` filter works, most others ignored. `GET /v1/sessions` (needs beta header) lists everything incl. thousands of bridge sessions.                                                                                                                                                                                                                                                  |
| Session metadata                     | `GET /v1/code/sessions/{cse_id}` → `{response_shape: {...}}`                                                                                                                                                                                                                               | `status` active/archived, `worker_status` idle/running/requires_action, `connection_status`, `status_bucket`, `environment_kind` (`anthropic_cloud` / `bridge` / `byoc` / `snap`), `config` (model, sources: `[{type:"git_repository", url, revision}]`, outcomes, origin), `external_metadata` (`current_branches`, `worktree_state`, `context_usage`, `rate_limit_info`, `post_turn_summary`, `pending_action`…), `tags`, `session_url`. |
| List/watch sessions                  | `GET /v1/code/sessions/watch` (SSE, `Last-Event-ID: <resume_token>`)                                                                                                                                                                                                                       | `sync`/`added`/`changed` frames.                                                                                                                                                                                                                                                                                                                                                                                                           |
| Full event log                       | `GET /v1/code/sessions/{id}/events?limit=200&sort_order=asc&cursor=…`                                                                                                                                                                                                                      | stream-json payloads (`user`, `assistant`, `system/*`, `result`, `tool_progress`, `rate_limit_event`, `control_*`, `env_manager_log`, …) incl. subagents (`agent_id`, `parent_tool_use_id`). `sequence_num` is a string; without `sort_order` the API returns newest-first pages and `cursor` pages backward; some reports of out-of-order seq.                                                                                            |
| Current transcript (teleport format) | `GET /v1/code/sessions/{id}/teleport-events?limit=1000&cursor=…`                                                                                                                                                                                                                           | transcript records since last compaction, no subagents; what `--teleport` uses.                                                                                                                                                                                                                                                                                                                                                            |
| Send a message (controller)          | `POST /v1/code/sessions/{id}/events` body `{session_id, events:[{payload:<stream-json user event>}]}`                                                                                                                                                                                      | payload `{type:"user", uuid?, message:{role:"user", content:[{type:"text",text}]}}`; acks `{results:[{event_id, sequence_num, duplicate}]}`.                                                                                                                                                                                                                                                                                               |
| Send a message (compat)              | `POST /v1/sessions/{id}/events` body `{events:[{type:"user", uuid, session_id, message:{role:"user",content}}]}`                                                                                                                                                                           | official CLI follow-up path.                                                                                                                                                                                                                                                                                                                                                                                                               |
| Follow-up via CLI                    | `claude -p "<text>" --cloud <id> --output-format json`                                                                                                                                                                                                                                     | works headless, no TTY, ~3 s, returns `{ok:true, session_id, url}`; needs cwd but not the repo.                                                                                                                                                                                                                                                                                                                                            |
| Create session (CLI)                 | interactive PTY: `claude --cloud "<prompt>"` (optionally `--model`, `ANTHROPIC_MODEL`)                                                                                                                                                                                                     | rejects `-p` / piped stdout ("interactive only"); asks workspace trust first. agentproto runs it under a PTY and scrapes the printed id/URL.                                                                                                                                                                                                                                                                                               |
| Create session (API, from CLI code)  | `POST /v1/sessions` body `{title, events: [], session_context: {sources, outcomes, model, …}, environment_id}` → `{id}` then `POST /v1/sessions/{id}/events`                                                                                                                               | `ccr-byoc-2025-07-29`; not confirmed end-to-end for `anthropic_cloud` with a web-chosen environment; needs live verification.                                                                                                                                                                                                                                                                                                              |
| Create session (routine)             | `POST /v1/code/triggers` (routines; `experimental-cc-routine-2026-04-01`)                                                                                                                                                                                                                  | one-off routine via `run_once_at` creates a cloud session; used by control-room because `--cloud` isn't headless.                                                                                                                                                                                                                                                                                                                          |
| Create session (web)                 | captured from claude.ai/code network when sending the first prompt                                                                                                                                                                                                                         | reverse-engineer from JS/HAR; likely the canonical path we want.                                                                                                                                                                                                                                                                                                                                                                           |
| Archive / rename / pin               | `POST /v1/code/sessions/{id}/archive`, `POST …/unarchive`, `PUT /v1/code/sessions/{id}` `{title}` / `{add_tags, remove_tags}` (`ui:pinned`), `POST …/mark_read`, `POST …/client/presence`                                                                                                  |                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Streaming                            | web WS `wss://claude.ai/v1/sessions/ws/{id}/subscribe?organization_uuid=…&from_event_id=…` (cookie auth, Cloudflare-protected), SSE `GET /v1/code/sessions/{id}/events/stream` (reported for code sessions), or polling `GET …/events` every 1–2 s                                         | WS through api.anthropic.com with OAuth was reported 403 for some session types. Polling is the known-reliable baseline.                                                                                                                                                                                                                                                                                                                   |
| Control / approvals                  | `control_request` / `control_response` / `control_cancel_request` events (`can_use_tool`, `AskUserQuestion` arrives as `can_use_tool`, `interrupt`, `set_model`, `set_permission_mode`, `apply_flag_settings`, `get_context_usage`, `get_usage`, `get_workspace_diff`, `side_question`, …) | For Remote-Control (bridge) sessions the worker dispatch table is documented in claude-rc-api. For **cloud** sessions the exact approval/interrupt transport (events POST? WS? which control_requests the VM-side harness honors) is unverified and is a key Phase-0 item.                                                                                                                                                                 |
| Environments                         | `GET /v1/environments`, `GET /v1/environment_providers/private/organizations/{orgId}/environments` (web), `POST /v1/environments/{id}/archive`                                                                                                                                             | list cloud environments for the picker.                                                                                                                                                                                                                                                                                                                                                                                                    |
| Teleport                             | `claude --teleport <id>`                                                                                                                                                                                                                                                                   | requires clean git checkout of the same repo, branch pushed; fetches branch & loads history locally.                                                                                                                                                                                                                                                                                                                                       |
| CLI strings seen in 2.1.353 binary   | `/v1/code/sessions`, `/v1/code/sessions/watch`, `/v1/code/triggers`, `/v1/sessions`, `/v1/environments/bridge`, `/v1/environment_providers/cloud/create`, `/v1/code/webhook-triggers/`, `/v1/code/runners/self-hosted/…`, `/v1/code/scm-connectors/{provider}/{id}/tunnel`                 | endpoint surface to explore via static analysis + HAR.                                                                                                                                                                                                                                                                                                                                                                                     |

### 2.4 Prior art (read these)

- **ThatCrispyToast/claude-rc-api** — `API_REFERENCE.md`: the most detailed reverse-engineered API
  reference (sessions `/v1/code/sessions/*`, events, `control_request` table, worker API,
  credentials/keychain/refresh rules, SSE). Some sections describe Remote Control (bridge) workers;
  read critically for cloud sessions.
- **agentproto/ts** `adapters/claude-code-cloud/CLAUDE-CODE-CLOUD.md` + `src/sessions-api.ts`:
  production notes for cloud sessions: start via PTY `claude --cloud`, follow-ups via
  `claude -p --cloud`, observe by polling `/events`, **cursor pages backward**, `sequence_num` as
  high-water mark, turn ends only on a new `result` event, repo prerequisites (clean tree, `origin`,
  pushed HEAD), `ANTHROPIC_MODEL` for model choice, credentials notes.
- **wangjohn/agent-archive** `dev/proposals/claude-code-cloud-pull.md`: endpoint evidence table
  (list, get, events, teleport-events), ID relationships, cursor/ordering caveats, CLI login
  refresh behavior (`claude --teleport <invalid>` refreshes token), terms-of-service note.
- **flopwire/flopwire** `notes/log/cloud-2026-10-03.md`: live cloud session field shapes,
  `environment_kind: anthropic_cloud`, `worker_status` transitions, follow-up delivery via
  `claude -p --cloud`, events read-receipt notes.
- **es617/cc-tap** `PROTOCOL.md`, **jsdvjx/claude-remote-protocol** `PROTOCOL.md`: browser HAR
  captures of session page load, REST + WS + polling, Cloudflare behavior (curl_cffi passes some
  HTTP but not WS; real browser needed).
- **N3mes1s/claude-teleport-analyzer**: read-only cloud session transcript tool (event types).
- **NoeticEcho/control-room** `runners/claude-code-cloud`: one-off routine approach to create cloud
  sessions when no human is at the keyboard.
- **anthropics/claude-code issue #115789**: headless `claude --cloud` launch feature request
  (confirms interactive-only constraint as of 2.1.340).
- **T3 Code** PR #30009, PR #17837, issue #15644 (see §1.5).

### 2.5 This machine

- `claude` CLI 2.1.353 installed (`~/.local/bin/claude`); `t3` 0.1.17 runs on 3773; `gh` logged in
  as `adrianjagielak`; npm **not** logged in locally (`npm whoami` → ENEEDAUTH) → publishing needs
  npm auth / trusted publisher configured for the GitHub Action; only Safari is installed
  (Playwright will need its own Chromium or a downloaded Chrome); `claude.ai/code` → 403 from curl.

---

## 3. Architecture options considered

| Option                                                          | What                                                                                                                                               | Pros                                                                                                                                                                                                    | Cons                                                                                                                                                                                             |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **A. Fork server + Claude Cloud provider driver (recommended)** | Pin fork to upstream stable tag; keep server code; replace Claude driver with cloud driver; small patch set; own update services                   | Full protocol compatibility day one ("Claude Code" provider, icon, models, all RPCs, orchestration, checkpoints, PR, settings); upstream features arrive via rebase; our own npm/GH-Actions/auto-update | Heavy repo & build toolchain; must keep fork synced; features that assume host-local execution (terminal, preview, worktrees, checkpoints) need semantic mapping or honest capability downgrades |
| **B. `claude` CLI shim under stock `t3` server**                | Emulator is a fake `claude` binary (Agent SDK stream-json over stdio) + browser/cloud bridge; stock official server and official updates untouched | Zero T3 fork; official `t3 update`/`t3 up` just work; shows Claude Code provider natively; stream-json shapes match cloud events                                                                        | Must impersonate CLI flags/auth/usage/model probes; local worktree still needs cloud sync; needs stock t3 server with an installed "claude"; not a standalone "environment"                      |
| **C. Clean-room T3 server reimplementation**                    | Standalone small server implementing HTTP + WS RPC subset                                                                                          | Full control, light                                                                                                                                                                                     | ~281 WS RPCs + 100 HTTP endpoints + Effect RPC framing + subscriptions; UI degradations; constant chase of upstream protocol; too slow for "feature complete"                                    |

Recommendation: **A**, with **B** as a 1–2 day spike if useful for validating the Claude side with a
real T3 app before investing in the fork (the cloud client + stream-json mapper is shared).

---

## 4. Experience gap list (T3 native feature → cloud reality)

| T3 experience                               | With Claude Cloud                                                                                                                          | Notes for design                                                                                                     |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| Provider "Claude Code" ready with models    | Driver `claudeAgent` snapshot: ready/authenticated, models = cloud model ids, effort/modes where supported                                 | Hide other providers; auth via emulator browser login; surface account email/plan.                                   |
| Projects = local folders/repos              | Local clone/mirror + GitHub `owner/name` mapping; cloud session runs on GitHub branch or uploaded bundle                                   | Push worktree branch before session start; handle repos without GitHub remote (bundle) and missing GitHub App/token. |
| New thread → agent runs                     | New cloud session (new VM) per thread                                                                                                      | Map thread ↔ `session_…`/`cse_…`; persist; reattach after restart.                                                   |
| Streaming transcript, tool calls, thinking  | Poll `/events` (1–2 s) → map stream-json payloads to T3 items; subagents via `parent_tool_use_id`/`agent_id` → T3 child threads            | Reuse ClaudeAdapter's SDK message mapping. `live text deltas` only if SSE/WS streaming works.                        |
| Follow-up turns, queued messages, steer     | `POST events` / `claude -p --cloud`; queued while running (folded into turn)                                                               | Verify how queueing/take-back maps to T3 steer/queue.                                                                |
| Stop / interrupt                            | Unverified for cloud sessions (control_request `interrupt`? no-op?); test                                                                  | Honest capability reporting.                                                                                         |
| Approvals, questions (`AskUserQuestion`)    | `requires_action`, `control_request`/`control_response`; mode "Accept edits"/"Plan"/"Auto"; likely default auto-accepts                    | Verify transport; map T3 runtime requests.                                                                           |
| Model, effort, permission mode pickers      | Cloud session config (`ANTHROPIC_MODEL` at start, `/model`, `/effort`, `set_*` controls if honored)                                        | Some are fixed at session start.                                                                                     |
| Diffs, changed files, checkpoints, rollback | Changes live in the cloud VM/branch; sync branch back to local worktree (fetch) or `claude --teleport`; checkpoints capture local git refs | Decide sync cadence (turn end); conversation rollback likely unsupported → declare honestly.                         |
| PR creation from T3                         | Branch pushed to GitHub; T3's GitHub integration can open PR from local mirror                                                             | Or cloud-side PR (Changes card) → surface link.                                                                      |
| Terminal panel                              | Runs on host, not in VM                                                                                                                    | Document; optional later via any VM shell API.                                                                       |
| Browser/preview                             | Host preview; VM dev servers not reachable                                                                                                 | Document.                                                                                                            |
| Usage limits                                | `external_metadata.rate_limit_info`, `get_usage`; plan usage windows                                                                       | Optional nice-to-have.                                                                                               |
| Open in claude.ai/code                      | Deep link `https://claude.ai/code/session_<id>`                                                                                            | Simple win.                                                                                                          |
| Import existing cloud sessions              | List active/recent `anthropic_cloud` sessions by repo; create threads                                                                      | Nice-to-have.                                                                                                        |
| Skills/MCP/hooks from local `~/.claude`     | Cloud VM uses repo files, cloud env vars/setup script                                                                                      | Manage expectations.                                                                                                 |
| Scheduled tasks, workflows, voice, mobile   | Server-side T3 features — keep working as in stock server                                                                                  | Free with fork.                                                                                                      |

---

## 5. Open questions the implementing session must answer empirically

1. Exact request(s) the claude.ai/code web app makes to create a cloud session (endpoint, body:
   environment, repo/branch, model, permission mode, initial prompt) and to answer
   approvals/questions/stop.
2. Whether CLI OAuth bearer tokens (from keychain) can do everything (create, send, approve,
   interrupt) or only read/send; whether browser cookies (`sessionKey`) are needed; whether
   `cf_clearance`/browser automation is required for those HTTP calls.
3. Cloud-session control channel: how `requires_action` prompts are delivered/answered; whether
   WS/SSE works with OAuth or only in-browser; whether polling can reply.
4. Interrupt/stop semantics for cloud sessions.
5. How cloud changes reach the user's branch: does the VM push automatically, commit locally, or
   only when asked? What do `worktree_state`, `current_branches`, PR events expose? How does
   teleport behave? Best sync strategy.
6. Session creation from the GitHub-less bundle path (`CCR_FORCE_BUNDLE=1`) and limits.
7. Model catalog, effort levels, modes, plan usage: where the web reads them.
8. Cloud environment list/create/update endpoints and default selection.
9. Login/lifetime: browser cookie expiry, `sessionKey` vs OAuth refresh, Cloudflare clearance
   lifetime, how to detect logged-out and prompt re-login.
10. Rate limits, error envelopes, archive/reclaim behavior, multi-org accounts.

---

## 6. Sources

- T3 Code repo: <https://github.com/pingdotgg/t3code> — docs: `docs/internals/01_architecture.md`,
  `03_providers.md`, `04_environment-auth.md`, `05_remote.md`, `07_server-updates.md`,
  `09_connection-runtime.md`, `docs/user/providers-claude.md`, `docs/user/cli.md`,
  `docs/user/outside-agents.md`, `docs/operations/00_development.md`, `TRADEMARK.md`.
- T3 Code PRs/issue: #30009, #17837, #15644.
- Claude docs: <https://code.claude.com/docs/en/claude-code-on-the-web>,
  <https://code.claude.com/docs/en/cloud-environments>, <https://code.claude.com/docs/en/web-quickstart>.
- <https://github.com/ThatCrispyToast/claude-rc-api> (`API_REFERENCE.md`)
- <https://github.com/agentproto/ts> (`adapters/claude-code-cloud/`)
- <https://github.com/wangjohn/agent-archive> (`dev/proposals/claude-code-cloud-pull.md`)
- <https://github.com/flopwire/flopwire> (`notes/log/cloud-2026-10-03.md`)
- <https://github.com/es617/cc-tap> (`PROTOCOL.md`)
- <https://github.com/jsdvjx/claude-remote-protocol> (`PROTOCOL.md`)
- <https://github.com/N3mes1s/claude-teleport-analyzer>
- <https://github.com/NoeticEcho/control-room> (`runners/claude-code-cloud`)
- <https://github.com/anthropics/claude-code/issues/115789>
- <https://platform.claude.com/docs/en/api/beta/sessions/create> (Managed Agents, different product)

---

## 7. Addendum (2026-12-22): final product notes, mobile oracle, API etiquette

- **Identity & infra done:** GitHub org `kiteport` (profile set: name, description, blog
  https://kiteport.dev, email hello@kiteport.dev) → public repo `kiteport/kiteport` (created by the
  user with initial commit: README stub `# kiteport` + GPL-3.0 LICENSE; description/homepage/15
  topics/Discussions/secret scanning set). Cloudflare zone `kiteport.dev` (id
  `c1b55479426318af31537b255b8c1e95`): Email Routing live — `hello@`, `contact@`, `admin@`,
  `security@`, `support@` + catch-all → `adrianjagielak+kiteport@gmail.com`. Site (separate repo
  `kiteport/kiteport.dev`) is post-v1.
- **Architecture council (3–0 fork):** Opus 5.5 / DeepSeek V4.1 Flash / GPT 6.3 Astra all voted to
  fork upstream rather than build from scratch; from-scratch (even with `@t3tools/contracts`) only
  becomes credible if the Phase-0 RPC census shows normal app flows touch ≤ ~25–35 RPCs. The web
  client + client-runtime reference 258 distinct `WS_METHODS`.
- **Claude mobile apps as cloud-session clients:** docs (`code.claude.com/docs/en/mobile`): the
  iOS/Android Claude app has a Code tab to start cloud sessions (repo/branch picker), monitor,
  answer questions, steer. Deep link `https://claude.ai/code/new?repo=owner/name&branch=…&mode=plan|code&model=…&q=…`.
  - iOS: App Store id 6473753684, bundle `com.anthropic.claude`, version 1.261218.19 (2026-12-20,
    ~173 MB, iOS ≥ 18); `itunes.apple.com/lookup?id=6473753684` works. decrypt.day page for the app
    is reachable (curl 200; mirror showed 1.261211.19 — lags App Store).
  - Android: `com.anthropic.claude` on Play (page reachable; version strings ~1.2612xx.19). Not on
    APKPure/APKMirror. Anonymous Play downloaders: EFF `apkeep -a com.anthropic.claude -d GooglePlay`
    (+ Aurora token dispenser auth token), `goopdl`, `playget`, `playfetch`, `gplay-cli`; Play
    serves split APKs.
  - Client identity headers seen in the wild: web `anthropic-client-platform: web_claude_ai`;
    desktop `desktop_app` + `anthropic-client-app: com.anthropic.claudefordesktop` +
    `anthropic-client-version`; Android telemetry shows `Anthropic-Device-ID` UUID. Mobile likely
    `ios`/`android` + `anthropic-client-app: com.anthropic.claude` + version (verify from the app).
    Cloud ingest treats `ios`/`android`/`web_claude_ai`/`desktop_app` as human controllers.
  - Open questions: does the mobile app hit `api.anthropic.com` directly (no Cloudflare)? Does it
    need App Attest / Play Integrity? Which endpoints does it use to create/stream/answer cloud
    sessions? IDA Pro 9.5 (+MCP), Xcode available on this Mac.
- **API etiquette design (polite client):** list from `GET /v1/code/sessions` or the `watch` SSE
  (~30–60 s, only while clients connected); never `GET /v1/sessions` for the sidebar; live-fetch
  only the viewed thread via `sequence_num` high-water marks (running ~1–2 s, requires_action
  ~2–3 s, idle-open ~5–10 s, stop on unsubscribe); presence heartbeat only while watching; TTL
  caches for environments/models/usage; concurrency cap, single-flight, Retry-After + jittered
  backoff; budgets: no viewers ≤1–2 req/min, viewing idle ≤~12 req/min, viewing running ≤~40
  req/min; `KITEPORT_POLL_PROFILE`; request ring buffer + stats in `kiteport doctor`.
- **Independence from `t3`:** `kiteport` never requires/imports/shells out to `t3`; own home
  `~/.kiteport`, own runtime cache, own service unit, own `KITEPORT_*` env vars (no `T3CODE_*`
  hijack), port 3774, separate environment ID; coexistence with a real `t3` on 3773 is an explicit
  test.
- **Follow-up council (3–0 standalone; 2–1 keep shared-only at first):**
  - Q1 GitHub fork vs standalone: all three (Opus, DeepSeek, Astra) said **keep `kiteport/kiteport`
    standalone** (not a GitHub fork). Reasons: GitHub hides forks from default repo/code search
    (checked: "t3code" → 1,122 results default vs 18,313 with `fork:true`; upstream has 17,948
    forks); forks start with Actions/Issues/Dependabot disabled; "Sync fork"/ahead-behind compares
    against upstream `main`, not stable tags; fork badge is effectively permanent (UI detach exists
    for public forks < 1 GB without children). Provenance instead via real upstream git history from
    `v0.1.17` (force-reset, no `--allow-unrelated-histories`), `upstream` remote, "Unofficial fork
    of T3 Code (MIT)" in README/description; upstream PRs → separate throwaway personal fork.
  - Q2 owned vs shared Claude session scope: Astra & Opus → ship **shared only** (one account-wide
    watch/list subscription; owned saves only ~1–2 req/min list poll + ~6–12 req/min per viewed
    idle thread, loses background completion/approval/title/external-reply fidelity). DeepSeek →
    build both, `shared` default, owned as thin opt-in policy. Consensus: `shared` is the default
    and only model in v1; optional `KITEPORT_SESSION_SCOPE=owned` (account-level) later as a thin
    policy; persist append-only event log (session id + sequence_num, transactional cursor
    advance); pause all traffic when no T3 clients connected; per-machine leader lock.
  - Final repo description: "T3 Code environments for Claude Code Cloud — every thread runs in its own
    cloud VM. An independent add-on environment for the T3 Code app. Not affiliated with T3 Tools,
    Inc. or Anthropic." Positioning: kiteport is its own product (an independent cloud environment /
    add-on for T3 Code), not marketed as a fork; upstream attribution stays in docs/licenses.
  - **Mobile-first transport**: default plan is to emulate the official iOS/Android Claude app
    endpoints as the primary transport (official cloud-session client, likely no Cloudflare wall,
    realistic client identity); web/cli-oauth are oracle + fallback if mobile is blocked (e.g.
    App Attest / Play Integrity).
