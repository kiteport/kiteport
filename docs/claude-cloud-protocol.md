# Claude Code Cloud protocol (observed)

Everything here is **undocumented and private**. Facts were verified live against
`api.anthropic.com` on 2026-12-22 (iOS) and 2026-12-23 (Android) with a Claude Code CLI OAuth login
(scope `user:sessions:claude_code`) and the mobile-client header profiles. Shapes are captured as
sanitized fixtures in `packages/claude-cloud/test/fixtures/` and checked by
`scripts/kiteport/compat-probe.mjs`.

## Auth

- **CLI OAuth (works today, default transport auth)**: macOS keychain item
  `Claude Code-credentials` → JSON `claudeAiOauth.{accessToken, refreshToken, expiresAt, scopes,
  subscriptionType, organizationUuid,…}`; elsewhere `~/.claude/.credentials.json`. The org UUID and
  account e-mail/plan come from `~/.claude.json` → `oauthAccount`.
- Optional CI override: `KITEPORT_CLAUDE_ACCESS_TOKEN` (+ `KITEPORT_CLAUDE_ORG_UUID`), never logged.
- **Browser login**: claude.ai/code is Cloudflare-protected (403 to curl). `kiteport login` opens
  claude.ai/code in a persistent Playwright profile (`~/.kiteport/browser`). Today the API transport
  authenticates with the CLI OAuth bearer; the browser profile stores the claude.ai login for the
  login flow/fallback. `sessionKey` cookie endpoints (website API) are behind Cloudflare and not
  used by the default client.
- A setup token (`sk-ant-oat01-…`) is insufficient (`oauth_scope_insufficient`).

## Transport profiles (`packages/claude-cloud/src/transport.ts`)

| Profile                    | `anthropic-client-platform` | Extra identity headers                                                                                                                                     | User-Agent                                                                | Verified live                                                                            |
| -------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `ios` (default for `auto`) | `ios`                       | `anthropic-client-app`, `-version` `1.261218.19`, `-build` `50433805564`, `-os-version` `26.2`, `-form-factor` `phone`, `-timezone`; `anthropic-device-id` | `Claude/1.261218.19 CFNetwork/3826.500.141 Darwin/25.1.0`                 | Yes: list envs/sessions, create, send, poll, archive; session `origin` becomes `ios`     |
| `android`                  | `android`                   | `anthropic-client-app`, `-version` `1.261221.19`, `-build` `26122119`, `-os-version` `36` (API level), `-timezone`; `anthropic-device-id`                  | `Claude com.anthropic.claude/1.261221.19 (Android 36) Claude/1.261221.19` | Yes: list envs/sessions, create, send, poll, archive; session `origin` becomes `android` |
| `web`                      | `web_claude_ai`             | —                                                                                                                                                          | Chrome UA                                                                 | Header set accepted; browser endpoints still behind Cloudflare                           |
| `cli-oauth`                | `web_claude_ai`             | —                                                                                                                                                          | `claude-cli/2.1.354 (external, cli)`                                      | Yes                                                                                      |

### iOS app-derived client identity (Claude 1.261218.19 IPA, 2026-12-22)

Static analysis of the decrypted iOS app (see `docs/mobile-transport.md`) shows the header set the
app attaches to Anthropic requests: `Anthropic-Client-Platform` (`ios`),
`Anthropic-Client-App` (`com.anthropic.claude`), `Anthropic-Client-Version`
(`CFBundleShortVersionString`), `Anthropic-Client-Build` (`CFBundleVersion` = `50433805564`),
`Anthropic-Client-OS-Version`, `Anthropic-Client-Form-Factor` (`phone|tablet|computer`),
`Anthropic-Device-ID`, and `anthropic-client-timezone` (`TimeZone.current.identifier`). Header
names also present but with value formats not decoded: `Anthropic-Client-Capabilities`,
`Anthropic-Client-Content-Width`, `Anthropic-Client-Analytics`, `Anthropic-Client-Request-Reason`,
`anthropic-client-hour-cycle`, `X-Client-Request-Id`. Trusted-device headers
(`X-Trusted-Device-Id|Timestamp|Signature|Token`) and `X-Ccr-Reads-Ahead-Of-Record` exist as well.

The app authenticates with a claude.ai **`sessionKey`** (keychain service
`com.anthropic.claude.SessionKeychain`) and a device-bound-session proof; it also knows
`/cai/oauth/authorize`, `oauth/authorize|code|device`, `X-Authorization` / `Bearer`. API hosts are
`https://api.anthropic.com` and `https://claude.ai/api`.

### Android app-derived client identity (Claude 1.261221.19 APK, 2026-12-23)

Static analysis of the Google Play app (base APK plus `config.arm64_v8a` and `config.xxhdpi` splits;
see `docs/mobile-transport.md`) shows:

- Identity headers: `Anthropic-Client-Platform` (`android`), `Anthropic-Client-App`
  (`com.anthropic.claude`), `Anthropic-Client-Version` (`1.261221.19`), `Anthropic-Client-Build`
  (`String.valueOf(versionCode)` = `26122119`), `Anthropic-Client-OS-Version`
  (`Build.VERSION.SDK_INT`, an API-level integer; Kiteport emulates `36`), `Anthropic-Device-ID`
  (random UUID v4 persisted in SharedPreferences key `device_id`), and lowercase
  `anthropic-client-timezone` (`ZoneId.systemDefault().getId()`, IANA).
- User-Agent: `Claude com.anthropic.claude/1.261221.19 (Android <SDK_INT>) Claude/1.261221.19`
  (the app inserts `large-device ` before the final `Claude/...` on Android PC/ARC). Accept-Language
  joins up to 3 locales with `", "` and `";q=0.9"`, `";q=0.8"`, ... (single `en-US` sends `en-US`).
- Android does **not** send `Anthropic-Client-Form-Factor` or `anthropic-client-hour-cycle`
  (those are iOS-only). It does send dynamic headers Kiteport omits:
  `Anthropic-Client-Capabilities` / `anthropic-client-capabilities` (per-endpoint feature lists
  such as `device_binding_v1`, `session_end_code_v1`, `foreground_v1`, `slate_harbor_v1`,
  `offline_refusal_v1`, `reply_cards_v1`), `Anthropic-Client-Content-Width` (dp),
  `Anthropic-Client-Analytics`, `anthropic-client-request-reason` (lowercase values like
  `background_read`, `widget_usage`, `user_open`, `user_save`, `routine_history`,
  `widget_signal`), `Anthropic-Mcp-Client-Roster`, and `X-Client-Request-Id` (random UUID v4 per
  API request). Common API headers: `Anthropic-Version: 2023-06-01`, `X-Organization-Uuid`, and
  default `Anthropic-Beta: ccr-byoc-2025-07-29` (endpoint-specific `ccr-triggers-2026-01-30`).
- Auth: claude.ai login in a WebView stores the `sessionKey` cookie family (`sessionKey`,
  `sessionKeyV2`, `sessionKeyV3`, `sessionKeyLC`, `sessionKeyV3LC`) plus `lastActiveOrg` in the
  WebView `CookieManager`; a device-bound `sessionBinding` cookie uses
  `Secure-Session-Registration` / `Secure-Session-Skipped` and `auth/session_reattest/*`. Trusted
  devices use `X-Trusted-Device-Token/Id/Timestamp/Signature` +
  `X-Trusted-Device-Signature-Format: 2`, `__Host-ant_trusted_device`, `auth/trusted_devices` and
  `/rotate_reattest`; Play Integrity tokens (`client_attestation.play_integrity_token`,
  `play_integrity_standard_token`) accompany login requests. `Authorization: Bearer` is used on
  `/v1/filestore/fs/createFile` and MCP OAuth; cloud-session calls rely on the cookies plus
  `X-Organization-Uuid`. API hosts: `https://api.anthropic.com`, `https://api-staging.anthropic.com`,
  `https://claude.ai`, `https://claude-ai.staging.ant.dev`.

Every request carries `Authorization: Bearer <token>`, `anthropic-version: 2023-06-01`, and
`x-organization-uuid: <org>` when known. Never mix one profile's headers with another profile's
cookie jar. The device id is random and persisted (0600) at `~/.kiteport/device-id`.

## Endpoints

| Purpose                             | Request                                                                                                                                                                                       | Notes                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| List cloud environments             | `GET /v1/environments` with `anthropic-beta: environments-2025-11-01`                                                                                                                         | Rows: `{id: "env_…", name, description, archived_at, config:{type:"anthropic_cloud", networking:{type}}, …}`. Cached 10 min.                                                                                                                                                                                                                                                       |
| List sessions                       | `GET /v1/code/sessions?statuses=active&limit=100&cursor=…`                                                                                                                                    | `{data, next_cursor, resume_token}`. Rows may include cloud + bridge duplicates for one id; dedupe, keep `environment_kind == "anthropic_cloud"`. Never use `GET /v1/sessions` for lists (thousands of bridge rows).                                                                                                                                                               |
| Session metadata                    | `GET /v1/code/sessions/{id}`                                                                                                                                                                  | `{response_shape: {…}}`: `status` active/archived, `worker_status` idle/running/requires_action/…, `status_bucket`, `environment_kind`, `config` (`model`, `sources`, `outcomes`, `origin`), `external_metadata` (`context_usage`, `post_turn_summary`, `open_ask`, `rate_limit_info`, …), `tags`, `session_url`.                                                                  |
| Create cloud session                | `POST /v1/sessions?beta=true` with `anthropic-beta: ccr-byoc-2025-07-29`; body `{title, events: [], session_context: {sources, outcomes, model}, environment_id, tags?}`                      | **Verified**: returns the session with `id: "session_<24>"`, `environment_kind: "anthropic_cloud"`, `session_url` (`https://claude.ai/code/cshk_…`). Works with `sources: []` (empty `/home/user`) or GitHub sources `[{type:"git_repository", url, revision:"refs/heads/<branch>"}]` (the VM clones public repos without a GitHub App; pushing back needs the Claude GitHub App). |
| Event log                           | `GET /v1/code/sessions/{id}/events?limit=200&sort_order=asc&cursor=<seq>`                                                                                                                     | `{data, resume_cursor, next_cursor?}`. With `sort_order=asc`, `cursor` is an **exclusive lower bound** and pages forward (verified). Without `sort_order`, pages are newest-first and cursor pages backward. `sequence_num` is a numeric **string**; use it as the high-water mark. First page with no cursor starts at the beginning in asc mode.                                 |
| Send user message                   | `POST /v1/code/sessions/{id}/events` body `{session_id, events:[{payload: {type:"user", uuid, message:{role:"user", content:[{type:"text",text}]}}}]}`                                        | Ack `{results:[{event_id, sequence_num, duplicate}]}`. Messages posted while running queue into the turn.                                                                                                                                                                                                                                                                          |
| Answer/approve                      | same endpoint, payload `{type:"control_response", response:{subtype:"success", request_id, response:{behavior:"allow", updatedInput}}}` or `{behavior:"deny", message}`                       | **Verified with AskUserQuestion**: worker sends `control_request {request_id, request:{subtype:"can_use_tool", tool_name:"AskUserQuestion", tool_use_id, input:{questions}, requires_user_interaction:true}}`; answering allow with `updatedInput` = tool input + `answers: {question: label}` resumes the turn.                                                                   |
| Interrupt                           | same endpoint, payload `{type:"control_request", request_id, request:{subtype:"interrupt"}}`                                                                                                  | **Verified**: worker replies `control_response {response:{still_queued:[]}}` and emits a `result` (`subtype: "error_during_execution"`) within ~1.5 s.                                                                                                                                                                                                                             |
| Other controls                      | `control_request` subtypes `set_model {model or null}`, `set_permission_mode {mode}`, `apply_flag_settings {settings:{effortLevel}}`, `stop_task {task_id}`, `background_tasks {tool_use_id}` | Accepted by cloud workers (the cloud session log shows them; worker behavior mirrors the remote-control table in claude-rc-api).                                                                                                                                                                                                                                                   |
| Watch feed                          | `GET /v1/code/sessions/watch?resume_token=<from list>` + `Last-Event-ID`                                                                                                                      | SSE: `:keepalive`, events `added`, `changed`, `sync` with session JSON. `400` without resume token; `410` when too old (re-list). Verified opening and receiving `added` frames.                                                                                                                                                                                                   |
| Per-session event stream            | `GET /v1/code/sessions/{id}/events/stream?from_sequence_num=N` (+ `Last-Event-ID`)                                                                                                            | SSE: replays persisted events then follows live; frames `client_event`, `ephemeral_event`, `session_update`, `delivery_update`, comments `:keepalive` (~15 s). Verified connecting and receiving `session_update`/keepalives. Polling remains the known-reliable baseline.                                                                                                         |
| Archive / unarchive / rename / tags | `POST /v1/code/sessions/{id}/archive`, `POST …/unarchive`, `PUT /v1/code/sessions/{id}` `{title}` or `{add_tags, remove_tags}`                                                                | Archive verified; archiving may trigger a client `control_request {subtype:"end_session", reason:"archived"}` in the log.                                                                                                                                                                                                                                                          |
| Presence                            | `POST /v1/code/sessions/{id}/client/presence` `{visible:true}`                                                                                                                                | Returns `refresh_after_seconds` (~20). Heartbeat only while a thread is viewed.                                                                                                                                                                                                                                                                                                    |

### Endpoints also seen in the mobile binaries (derived facts)

The Android binary (1.261221.19) builds the same surface: `v1/code/sessions` (list/create),
`v1/code/sessions/{id}`, `/events`, `/events/stream` (`from_sequence_num`,
`Accept: text/event-stream`), `watch`, `:resolve`, `v1/code/session-preselect`, session subpaths
(`/archive`, `/unarchive`, `/client/presence`, `/mark_read`, `/ping`, `/feedback`, `/share`,
`/share/secret-scan`, `/files`, `/files/uploads`, `/file/download`, `/preview-status`,
`/preview/{port}`, `/composer_notices/{noticeId}/dismiss`, browser/login-request subpaths), and
environment endpoints under
`v1/environment_providers/private/organizations/{org}/environments` (with `/cloud/create`,
`/cloud/ensure_default`, `/{environmentId}`, `/{environmentId}/archive`). Android additionally
has `v1/code/triggers`, `v1/code/webhook-triggers`, `v1/code/channels` (messages/presence/files/pull
requests) and `v1/code/notifications`.

iOS binary facts:

- Sessions: `GET/POST v1/code/sessions`, `v1/code/sessions/{id}`, `GET v1/code/sessions/watch`
  (handles `missing_resume_token`, `resume_token_expired`, `closed_before_first_frame`; ignores
  unknown event types), `v1/code/sessions:resolve`, `v1/code/session-preselect`.
- Streaming: `GET /v1/code/sessions/{id}/events/stream` with `from_sequence_num` and
  `at_sequence_num` query keys, `Accept: application/json, text/event-stream`; the app has SSE
  decoders for `client_event` and other frame data. History reads carry
  `X-Ccr-Reads-Ahead-Of-Record`.
- More session subpaths: `/client/presence`, `/title`, `/share`, `/share/secret-scan`, `/files`,
  `/files/prepare-upload`, `/files/uploads`, `/files:delete`, `/files:mkdir`, `/files:open`,
  `/files:write`, `/preview`, `/preview-token`, `/preview-status`, `/pull_requests`, `/projects`,
  `/projects_v2`, `/tool_approval`, `/permission_mode_policy`, `/composer_notices`,
  `/model_selector_state/chat`, `/stop_response`, `/notice`, `/private_notices`.
- Cloud environments: `v1/environment_providers/private/organizations/{org}/environments` (query
  keys `include_personal_environments`, `include_fallback`, `include_repositories`,
  `include_default_model`), `…/environments/cloud/create`, `…/environments/cloud/ensure_default`,
  `v1/code/environments/{id}/directory_listing`, `v1/code/environment-repositories`.
- App Attest / trusted devices (optional unless the org requires trusted devices):
  `api/auth/app_attest/challenge`, `api/auth/app_attest/register`, `api/auth/trusted_devices`,
  `api/auth/trusted_devices/{id}/rotate_reattest`; entitlement
  `com.apple.developer.devicecheck.appattest-environment = production`.

### ID forms

`session_<24>` (web/CLI/create response/URLs) and `cse_<same 24>` (list/get) both resolve on
`/v1/code/sessions/*`. Events also carry the VM's internal Claude Code `session_id` UUID.

### Event envelope and payloads

Envelope: `{sequence_num, event_id, event_type, source, created_at, device_attestation_status,
sent_by_account_id?, received_at?, processing_at?, processed_at?, payload}`. `source` is `client`
(controller) or `worker` (cloud VM Claude Code). `payload` is a Claude Code `stream-json` message —
the same family the upstream T3 `ClaudeAdapter` maps:

| payload.type                                                                                                                                                             | Meaning                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `system` (`subtype: init`, `status`, `background_tasks_changed`, `task_started`, `updated`, `notification`, `compact_boundary`, `informational`, `vcs_state_changed`, …) | Worker state; `init` carries `model`, `permissionMode`, `tools`, `agents`, `claude_code_version`, `capabilities`, … and is re-emitted on changes.         |
| `user` (source client = prompt echo; source worker = `tool_result` blocks)                                                                                               | Tool results and echoes.                                                                                                                                  |
| `assistant`                                                                                                                                                              | `message.content` blocks: `text`, `thinking`, `tool_use`, …                                                                                               |
| `result`                                                                                                                                                                 | **A turn ends only on a new `result` event** (`subtype`: `success`, `error_during_execution`, …; `is_error`, `usage`, `total_cost_usd`, `modelUsage`, …). |
| `control_request` / `control_response` / `control_cancel_request`                                                                                                        | Control channel (`source` says who sent it).                                                                                                              |
| `stream_event`, `rate_limit_event`, `tool_progress`, `tool_use_summary`, `autocompact_state`, `env_manager_log`, `conversation_reset`                                    | Auxiliary; `env_manager_log` shows provisioning/clone/setup/start steps.                                                                                  |

Real examples are in `packages/claude-cloud/test/fixtures/session-events-sample.json`.

## Source / git behaviour observed live

- With `sources: [{type:"git_repository", url:"https://github.com/kiteport/kiteport",
  revision:"refs/heads/<branch>"}]` the VM logged `Cloning repository kiteport/kiteport` → completed
  in ~2 s, checked out `<branch>` and ran the agent there. Public clones work without the Claude
  GitHub App.
- `git push` from inside the VM failed with `remote: Claude doesn't have GitHub access to
  kiteport/kiteport for your organization. An org admin can install the Claude GitHub App…`. The
  cloud VM also installed a Stop hook that reminds the agent when commits are unpushed. Repos where
  the Claude GitHub App is installed (or `/web-setup` token connected) can be pushed to from the VM.
- Creating a session with `sources: []` gives an empty `/home/user` workspace; tools and Q&A work.

## Errors and rate limits

- Error envelope: `{type:"error", error:{type, message}, request_id}` (`authentication_error`,
  `permission_error`, `invalid_request_error`, `not_found_error`, `rate_limit_error`,
  `api_error`, `overloaded_error`). `429` carries `retry-after`; the gateway honours it and backs
  off exponentially with jitter.
- GETs retry; POSTs retry only when explicitly safe (event sends are deduped by `uuid`).
- `watch` returns 410 when the resume token is too old → re-list.

## Known unknowns / follow-ups

- Both mobile binaries are analyzed and verified live (iOS `1.261218.19`, Android `1.261221.19`):
  iOS header values for Capabilities/Content-Width/Analytics/Request-Reason/hour-cycle/
  `X-Client-Request-Id` were not decoded and are omitted from requests; Android's dynamic
  Capabilities/Content-Width/Analytics/Request-Reason/`X-Client-Request-Id` headers are decoded
  by name/shape but omitted. No live capture from either running app has been compared to Kiteport.
- Both apps authenticate with a claude.ai `sessionKey` cookie (Android uses the `sessionKeyV2/V3/LC`
  family plus `sessionBinding`); Kiteport sends the CLI OAuth bearer instead. A pure browser-login
  token exchange remains open.
- `events/stream` live frames (not just keepalive/`session_update`) have not been replayed through
  the client yet; polling is the reliable baseline (the iOS app itself uses `/events/stream`).
- iOS App Attest / Android Play Integrity and trusted-device enrollment are not implemented; live
  probes for both platforms succeeded without them, but organizations that require trusted devices
  would need the app's attestation flow.
- Whether the cloud worker accepts `apply_flag_settings` for effort on older cloud containers;
  accepted into the log, effect should be verified by model/effort output.
- Web login alone (without the CLI OAuth login) does not yet issue API bearer tokens; the browser
  profile is a login/fallback profile today.
- VM push-back requires the Claude GitHub App (or connected GitHub token); without it, commits stay
  in the VM unless pulled via `claude --teleport` or copied.
- Terms note: Anthropic's legal page says developers may not collect, store or intermediate
  Claude.ai credentials or session tokens. Kiteport keeps credentials locally only; do not build a
  hosted multi-tenant credential service from it.
