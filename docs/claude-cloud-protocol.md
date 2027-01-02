# Claude Code Cloud protocol (observed)

Everything here is **undocumented and private**. Facts were verified live against
`api.anthropic.com` on 2026-12-22 (iOS) and 2026-12-23 (Android) with a Claude Code CLI OAuth login
(scope `user:sessions:claude_code`) and the mobile-client header profiles; the `ios` profile was
refined from a live Proxyman capture of the real app on 2026-12-23, and both profiles were
re-verified live on 2026-12-25 with the refreshed iOS `1.261223.19`/Android `1.261223.19` identities,
on 2026-12-26 with the refreshed Android `1.261224.19` identity, on 2026-12-27 with the refreshed
Android `1.261225.19` identity, on 2026-12-30 with the refreshed Android `1.261228.19` identity,
on 2026-12-31 with the refreshed iOS `1.261225.19`/Android `1.261229.19` identities, on
2027-01-01 with the refreshed Android `1.261230.19` identity, and on 2027-01-02 with the refreshed
Android `1.261231.19` identity (compat probe `ok`, no shape drift, 15 events, archived; iOS transport
probe on 2026-12-31 `ok`, 11 requests, archived; Android transport probe on 2027-01-02 `ok`, 12
requests, archived). The browser-login OAuth
exchange uses the Claude Code CLI client/endpoints; its authorize redirect was exercised in a real
Playwright browser and the token endpoint's payload/error shape verified, with a redacted fixture
in `packages/claude-cloud/test/fixtures/oauth-browser-exchange.json`. Shapes are captured as
sanitized fixtures in `packages/claude-cloud/test/fixtures/` and checked by
`scripts/kiteport/compat-probe.mjs`.

## Auth

- **Precedence:** `KITEPORT_CLAUDE_ACCESS_TOKEN` (+ optional `KITEPORT_CLAUDE_ORG_UUID`) env
  override → valid Claude Code CLI OAuth login → valid browser-derived OAuth login
  (`~/.kiteport/oauth.json`) → expired entries (CLI before browser). Tokens are never logged.
- **CLI OAuth**: macOS keychain item `Claude Code-credentials` → JSON
  `claudeAiOauth.{accessToken, refreshToken, expiresAt, scopes, subscriptionType,
  organizationUuid,…}`; elsewhere `~/.claude/.credentials.json`. The org UUID and account
  e-mail/plan come from `~/.claude.json` → `oauthAccount`. Kiteport only reads this grant (the CLI
  owns its rotating refresh token).
- **Browser login (works without the CLI)**: claude.ai/code is Cloudflare-protected (403 to curl).
  `kiteport login` opens claude.ai/code in a persistent Playwright profile (`~/.kiteport/browser`)
  and detects the `sessionKey` cookie. The same browser context then completes the Claude Code
  OAuth authorization-code + PKCE flow:
  - authorize: `GET https://claude.ai/oauth/authorize` (`code=true`,
    `client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e`, `response_type=code`,
    `scope=user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload`,
    `redirect_uri=http://127.0.0.1:<ephemeral>/callback`, S256 PKCE + state). The CLI's current
    `https://claude.com/cai/oauth/authorize` redirects here. If claude.ai shows a consent screen,
    Kiteport clicks Authorize (the user can also click it).
  - token exchange: JSON `POST https://platform.claude.com/v1/oauth/token`
    (`grant_type=authorization_code`, `code`, `redirect_uri`, `client_id`, `code_verifier`, `state`)
    with `anthropic-beta: oauth-2025-04-20` and a normal SDK-like user agent (a bare curl UA can
    get 429). Response: `access_token`, `refresh_token`, `expires_in`, `scope`, `account`,
    `organization`.
  - profile: `GET https://api.anthropic.com/api/oauth/profile` (Bearer + `oauth-2025-04-20`) gives
    e-mail, org name and plan (`account.has_claude_max|pro`, `organization.organization_type`).
  - storage: `~/.kiteport/oauth.json` (0600) in a CLI-like `claudeAiOauth` / `account` shape.
    Kiteport refreshes this grant itself on use:
    `POST https://platform.claude.com/v1/oauth/token` with `grant_type=refresh_token`,
    `refresh_token`, `client_id`, optional `scope`; refresh tokens rotate, so the new file is saved.
  - `sessionKey` cookie endpoints on `claude.ai/api` (organizations, usage) reject OAuth bearers
    and sit behind Cloudflare; Kiteport uses them only inside the Playwright browser context if
    needed, not for default API traffic. Fixture: `test/fixtures/oauth-browser-exchange.json`.
- A setup token (`sk-ant-oat01-…`) is insufficient (`oauth_scope_insufficient`).

## Transport profiles (`packages/claude-cloud/src/transport.ts`)

| Profile              | `anthropic-client-platform` | Extra identity headers                                                                                                                                                                                                                                        | User-Agent                                                                | Verified live                                                                                                     |
| -------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `ios`                | `ios`                       | `anthropic-client-app`, `-version` `1.261225.19`, `-build` `51886256829`, `-os-version` `27.2.1`, `-timezone`, `-capabilities`, `anthropic-device-id`, `x-client-request-id` (UUID), `x-expected-account` (when known); form-factor omitted on cloud requests | `Claude/51886256829 CFNetwork/3896.200.61 Darwin/27.2.0`                  | Yes: list envs/sessions, create, send, poll, archive; session `origin` becomes `ios` (re-verified 2026-12-31)     |
| `android`            | `android`                   | `anthropic-client-app`, `-version` `1.261231.19`, `-build` `26123119`, `-os-version` `36` (API level), `-timezone`; `anthropic-device-id`                                                                                                                     | `Claude com.anthropic.claude/1.261231.19 (Android 36) Claude/1.261231.19` | Yes: list envs/sessions, create, send, poll, archive; session `origin` becomes `android` (re-verified 2027-01-02) |
| `cli-oauth` (`auto`) | `claude_code_cli`           | —                                                                                                                                                                                                                                                             | `claude-cli/2.1.354 (external, cli)`                                      | Yes                                                                                                               |

There is no web profile. Requests that carry a browser `Origin` header fail with `401 CORS requests
must set 'anthropic-dangerous-direct-browser-access' header`, and without it `web_claude_ai` messages
still go unstamped (next section).

### iOS app-derived client identity (Claude 1.261225.19 IPA, 2026-12-31; runtime capture 2026-12-23)

### Who Claude thinks sent a message (`client_platform`, verified 2026-12-25)

The server stamps `client_platform` on stored `user` payloads from the `anthropic-client-platform`
header, but only when the header fits the OAuth client behind the bearer. The worker hands an
unstamped message to Claude as one from another Claude session, not from the user, and Claude then
answers things like "a peer Claude session sent me this". With Kiteport's Claude Code OAuth bearer:

| `anthropic-client-platform` | Stored `client_platform` | Claude says the sender is |
| --------------------------- | ------------------------ | ------------------------- |
| `claude_code_cli`           | `claude_code_cli`        | the user                  |
| `ios`                       | absent                   | another session           |
| `android`                   | absent                   | another session           |
| `web_claude_ai`             | absent                   | another session           |

The stamp is per message: a session created as `ios` recovers on the next message sent as
`claude_code_cli`. A turn still ends in `result/success` without the stamp, so check the stamp, not
the reply. `client_platform` is the server's field; never write it into a payload.

The `ios` profile sends the headers the real app sends on cloud-session requests (see
`docs/mobile-transport.md`): `Anthropic-Client-Platform: ios`, `Anthropic-Client-App:
com.anthropic.claude`, `Anthropic-Client-Version: 1.261225.19`, `Anthropic-Client-Build:
51886256829`, `Anthropic-Client-OS-Version: 27.2.1`, `Anthropic-Device-ID`,
`anthropic-client-timezone`, `User-Agent: Claude/51886256829 CFNetwork/3896.200.61 Darwin/27.2.0`
(build substituted; runtime capture with build `50433805564` had `Claude/50433805564 ...`;
the `1.261225.19` binary keeps the same 141-instruction header builder and CFBundle version helper
structure as `1.261223.19`, built against iOS 27.3 SDK but still supporting iOS 18.0 and sent with
the emulated `27.2.1` OS version),
`Accept-Language: en-PL, pl-PL;q=0.9`, `X-Client-Request-Id` (fresh UUID per request),
`X-Expected-Account` (account UUID), and `Anthropic-Client-Capabilities` (endpoint-specific;
default representative value for watch/create/presence). `Anthropic-Client-Form-Factor` is absent
on `/v1/code/*`; `Content-Width`, `Analytics`, `Request-Reason` and `anthropic-client-hour-cycle`
were absent from the cloud-session capture and stay omitted. Datadog telemetry headers
(`traceparent`/`tracestate`/`baggage`/`x-datadog-*`) are also omitted. Trusted-device headers
(`X-Trusted-Device-Id|Timestamp|Signature|Token`) and `X-Ccr-Reads-Ahead-Of-Record` exist.

The app authenticates with a claude.ai **`sessionKey`** (keychain service
`com.anthropic.claude.SessionKeychain`) and a device-bound-session proof; it also knows
`/cai/oauth/authorize`, `oauth/authorize|code|device`, `X-Authorization` / `Bearer`. API hosts are
`https://api.anthropic.com` and `https://claude.ai/api`. Runtime capture showed cloud-session
traffic going to `claude.ai/v1/code/*` with `Cookie: sessionKey=…` (+ Cloudflare cookies) and
`X-Expected-Account`, and **no `Authorization` header**. Kiteport still sends `Authorization:
Bearer <token>` to `api.anthropic.com` with `anthropic-version: 2023-06-01` and
`x-organization-uuid: <org>`; switching to `sessionKey` is a separate task.

### Android app-derived client identity (Claude 1.261231.19 APK, 2027-01-02)

Static analysis of the Google Play app (base + `config.arm64_v8a` + `config.xxhdpi` splits
downloaded via `goopdl` on 2027-01-02; see `docs/mobile-transport.md`) shows:

- Identity headers: `Anthropic-Client-Platform` (`android`), `Anthropic-Client-App`
  (`com.anthropic.claude`), `Anthropic-Client-Version` (`1.261231.19`), `Anthropic-Client-Build`
  (`String.valueOf(versionCode)` = `26123119`), `Anthropic-Client-OS-Version`
  (`Build.VERSION.SDK_INT`, an API-level integer; Kiteport emulates `36`), `Anthropic-Device-ID`
  (random UUID v4 persisted in SharedPreferences key `device_id`), and lowercase
  `anthropic-client-timezone` (`ZoneId.systemDefault().getId()`, IANA). The identity builder stays
  `i47.v` (constructed in `i47.bs` case 16; was `i47.cb` case 3 in `1.261230.19`) with the same
  6-header map.
- User-Agent: `Claude com.anthropic.claude/1.261231.19 (Android <SDK_INT>) Claude/1.261231.19`
  (helper `f94.j.C8`, was `g03.bl.C3`; the app inserts `large-device ` before the final `Claude/...`
  on Android PC/ARC). Accept-Language joins up to 3 locales with `", "` and `";q=0.9"`, `";q=0.8"`,
  ... (single `en-US` sends `en-US`).
- Android does **not** send `Anthropic-Client-Form-Factor` (iOS-only). `anthropic-client-hour-cycle`
  appears in the `1.261222.19`+ dex (`h24` or `h12`, attached alongside `anthropic-client-timezone`
  when the device 24-hour Boolean is non-null; Kiteport omits it). In `1.261231.19` the
  timezone/hour-cycle helpers are in `i15.br` (`BT`/`Q`) with the request interceptor in `j65.m`
  (cases 21/22; `1.261230.19` had `i18.gg` `C2`/`R` and `j71.d7` cases 17/18).
  It does send dynamic headers
  Kiteport omits: `Anthropic-Client-Capabilities` / `anthropic-client-capabilities` (per-endpoint
  feature lists such as `device_binding_v1`, `session_end_code_v1`, `foreground_v1`,
  `slate_harbor_v1`, `offline_refusal_v1`, `reply_cards_v1`, `linked_artifacts_v1`;
  `1.261228.19` added `alarm_delete_v0`, `alarm_search_v0`, `computer_key_statement_v1`,
  `folder_change_v0`, `folder_list_v0`, `folder_read_v0`, `folder_request_v0`, unchanged in
  `1.261229.19` and `1.261230.19`; `1.261231.19` adds `logged_ask_requests_v1` and `picker_v2`),
  `Anthropic-Client-Content-Width` (dp),
  `Anthropic-Client-Analytics`, `anthropic-client-request-reason` (lowercase values like
  `background_read`, `widget_usage`, `user_open`, `user_save`, `routine_history`,
  `widget_signal`), `Anthropic-Mcp-Client-Roster`, and `X-Client-Request-Id` (random UUID v4 per
  API request). Common API headers: `Anthropic-Version: 2023-06-01`, `X-Organization-Uuid`, and
  default `Anthropic-Beta: ccr-byoc-2025-07-29` (endpoint-specific `ccr-triggers-2026-01-30`).
- Auth: claude.ai login in a WebView stores the `sessionKey` cookie family (`sessionKey`,
  `sessionKeyV2`, `sessionKeyV3`, `sessionKeyLC`, `sessionKeyV3LC`) plus `lastActiveOrg` in the
  WebView `CookieManager`; a device-bound `sessionBinding` cookie uses
  `Secure-Session-Registration` / `Secure-Session-Skipped` and `auth/session_reattest/*` (in
  `1.261231.19` also `auth/session_reattest/device_key/challenge`, plus auth marker paths for MFA,
  phone verification, Google/magic-link verification and watch-session). Trusted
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

| Purpose                             | Request                                                                                                                                                                                                                                                                          | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| List cloud environments             | `GET /v1/environments` with `anthropic-beta: environments-2025-11-01`                                                                                                                                                                                                            | Rows: `{id: "env_…", name, description, archived_at, config:{type:"anthropic_cloud", networking:{type}}, …}`. Paged: `has_more`, `last_id`, next page with `after_id=<last_id>`. Cached 10 min.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| List sessions                       | `GET /v1/code/sessions?statuses=active&limit=100&cursor=…`                                                                                                                                                                                                                       | `{data, next_cursor, resume_token}`. Rows may include cloud + bridge duplicates for one id; dedupe, keep `environment_kind == "anthropic_cloud"`. Never use `GET /v1/sessions` for lists (thousands of bridge rows). iOS app capture used `limit=200&include_pinned_beyond_page=true&include_files_at_risk=true&statuses=active&statuses=paused&statuses=provision_failed`.                                                                                                                                                                                                                                                                                                               |
| Session metadata                    | `GET /v1/code/sessions/{id}`                                                                                                                                                                                                                                                     | `{response_shape: {…}}`: `status` active/archived, `worker_status` idle/running/requires_action/…, `status_bucket`, `environment_kind`, `config` (`model`, `sources`, `outcomes`, `origin`), `external_metadata` (`context_usage`, `post_turn_summary`, `open_ask`, `rate_limit_info`, …), `tags`, `session_url`.                                                                                                                                                                                                                                                                                                                                                                         |
| Create cloud session                | `POST /v1/sessions?beta=true` with `anthropic-beta: ccr-byoc-2025-07-29`; body `{title, events: [], session_context: {sources, outcomes, model}, environment_id, tags?}`                                                                                                         | **Verified**: returns the session with `id: "session_<24>"`, `environment_kind: "anthropic_cloud"`, `session_url` (`https://claude.ai/code/cshk_…`). Works with `sources: []` (empty `/home/user`) or GitHub sources `[{type:"git_repository", url, revision:"refs/heads/<branch>"}]` (the VM clones public repos without a GitHub App; pushing back needs the Claude GitHub App). iOS app capture used `POST /v1/code/sessions` body `{config:{effort_level,model,sources}, environment_id, idempotency_key, product_surface:"code-remote", title, title_generated}` → `{deduplicated, session}` with id `cse_…`.                                                                        |
| Event log                           | `GET /v1/code/sessions/{id}/events?limit=200&sort_order=asc&cursor=<seq>`                                                                                                                                                                                                        | `{data, resume_cursor, next_cursor?}`. With `sort_order=asc`, `cursor` is an **exclusive lower bound** and pages forward (verified). Without `sort_order`, pages are newest-first and cursor pages backward. `sequence_num` is a numeric **string**; use it as the high-water mark. First page with no cursor starts at the beginning in asc mode.                                                                                                                                                                                                                                                                                                                                        |
| Send user message                   | `POST /v1/code/sessions/{id}/events` body `{session_id, events:[{payload: {type:"user", uuid, message:{role:"user", content:[…]}}}]}`                                                                                                                                            | Content blocks: `text` (`{type:"text",text}`), `image` (`{type:"image",source:{type:"base64",media_type,data}}`), `tool_result`. `document` blocks are accepted but ignored by the cloud worker (verified live, 2026-12-23). Ack `{results:[{event_id, sequence_num, duplicate}]}` (iOS capture also returned `attestation_feedback` and sent a plain-string `content` for simple text; Kiteport uses content blocks, both accepted). Messages posted while running queue into the turn.                                                                                                                                                                                                  |
| Answer/approve                      | same endpoint, payload `{type:"control_response", response:{subtype:"success", request_id, response:{behavior:"allow", updatedInput}}}` or `{behavior:"deny", message}`                                                                                                          | **Verified with AskUserQuestion**: worker sends `control_request {request_id, request:{subtype:"can_use_tool", tool_name:"AskUserQuestion", tool_use_id, input:{questions}, requires_user_interaction:true}}`; answering allow with `updatedInput` = tool input + `answers: {question: label}` resumes the turn.                                                                                                                                                                                                                                                                                                                                                                          |
| Interrupt                           | same endpoint, payload `{type:"control_request", request_id, request:{subtype:"interrupt"}}`                                                                                                                                                                                     | **Verified**: worker replies `control_response {response:{still_queued:[]}}` and emits a `result` (`subtype: "error_during_execution"`) within ~1.5 s.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Other controls                      | `control_request` subtypes `set_model {model or null}`, `set_permission_mode {mode}`, `apply_flag_settings {settings:{effortLevel}}`, `stop_task {task_id}`, `background_tasks {tool_use_id}`                                                                                    | Accepted by cloud workers (the cloud session log shows them; worker behavior mirrors the remote-control table in claude-rc-api).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| MCP controls                        | `control_request` subtypes `mcp_status {}`, `mcp_reconnect {serverName}`, `mcp_read_resource {serverName,uri}`, `mcp_authenticate {serverName}`, `mcp_oauth_callback_url {serverName,callbackUrl}`, `mcp_call {tool,arguments,result_not_for_model}`, `list_permission_rules {}` | Client control requests are echoed as `source:"client"` events; worker replies are stored `control_response` events (`response:{subtype:"success"\|"error",request_id,response?,error?}`). **Verified**: `mcp_status` replies with `{mcpServers:[{name,status,scope,source,serverInfo,tools,…}]}` (no config with `mcp_status_no_config_v1`); `mcp_reconnect` succeeds; `list_permission_rules` replies `{state:{rules,…}}`; `mcp_read_resource` errors on a missing resource. `POST …/events` rejects `mcp_call` for cloud-provided tools with `400 invalid_request_error`, `reason:"direct_execution_not_accepted"` (“this session does not accept an mcp_call request for that tool”). |
| Session title                       | `control_request` `{subtype:"generate_session_title", description, persist}`                                                                                                                                                                                                     | **Verified** (2026-12-25): the worker writes a title from `description` alone and replies `control_response {response:{subtype:"success", request_id, response:{title}}}`. See [Session titles](#session-titles-generate_session_title-verified-2026-12-25).                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Watch feed                          | `GET /v1/code/sessions/watch?resume_token=<from list>` + `Last-Event-ID`; iOS capture also used `?session_ids=<id>`                                                                                                                                                              | SSE: `:keepalive`, events `added`, `changed`, `sync` with session JSON. `400` without resume token; `410` when too old (re-list). Verified opening and receiving `added` frames; runtime capture received 8 `sync`, 5 `added`, 29 `changed` frames across watch connections. Answered `404 endpoint not enabled` on 2026-12-25.                                                                                                                                                                                                                                                                                                                                                           |
| Per-session event stream            | `GET /v1/code/sessions/{id}/events/stream?from_sequence_num=N` (+ `Last-Event-ID`)                                                                                                                                                                                               | SSE: replays persisted events then follows live; frames `client_event`, `ephemeral_event`, `session_update`, `delivery_update`, comments `:keepalive` (~15 s). Verified connecting and receiving `session_update`/keepalives. Response headers arrive within 0.3 s, also for an idle session with nothing to replay (measured 2026-12-25). Kiteport consumes `client_event` envelopes (with `from_sequence_num`/`Last-Event-ID` reconnect and dedupe); polling remains the reliable fallback.                                                                                                                                                                                             |
| Archive / unarchive / rename / tags | `POST /v1/code/sessions/{id}/archive`, `POST …/unarchive`, `PUT /v1/code/sessions/{id}` `{title}` or `{add_tags, remove_tags}`                                                                                                                                                   | **Verified** (2026-12-25): archive is repeatable and logs a client `control_request {subtype:"end_session", reason:"archived"}`; sending to an archived session is `409 … is not active`; unarchive then send resumes with context; unarchiving an active session is `409`. Session JSON has `status:"archived"` and no `archived_at`.                                                                                                                                                                                                                                                                                                                                                    |
| Presence                            | `POST /v1/code/sessions/{id}/client/presence` `{visible:true}`; iOS capture sent `{clear:false, client_id}`                                                                                                                                                                      | Returns `refresh_after_seconds` (~20). Heartbeat only while a thread is viewed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

### Endpoints also seen in the mobile binaries (derived facts)

The Android binary (1.261231.19) builds the same surface: `v1/code/sessions` (list/create),
`v1/code/sessions/{id}`, `/events`, `/events/stream` (`from_sequence_num`,
`Accept: text/event-stream`), `watch`, `:resolve`, `v1/code/session-preselect`, session subpaths
(`/archive`, `/unarchive`, `/client/presence`, `/mark_read`, `/ping`, `/feedback`, `/share`,
`/share/secret-scan`, `/files`, `/files/uploads`, `/file/download`, `/preview-status`,
`/preview/{port}`, `/composer_notices/{noticeId}/dismiss`, browser/login-request subpaths), and
environment endpoints under
`v1/environment_providers/private/organizations/{org}/environments` (with `/cloud/create`,
`/cloud/ensure_default`, `/{environmentId}`, `/{environmentId}/archive`). Android additionally
has `v1/code/triggers`, `v1/code/webhook-triggers`, `v1/code/channels` (messages/presence/files/pull
requests) and `v1/code/notifications`. Compared with `1.261230.19`, the `1.261231.19` jadx literal
set (156 paths) keeps all of these and adds nine: `v1/code/channels/{channel_id}/files:download`,
`v1/code/channels/{channel_id}/messages/{message_id}/actions/{action_id}/press`,
`v1/code/channels/{channel_id}/setup-proposals/{message_id}/items:apply`, `v1/code/chrome-use`,
`v1/code/github/mark-pull-request-ready-for-review`, `v1/code/github/set-pull-request-auto-merge`,
`v1/code/sessions/{sessionId}/app_messages`, `v1/code/shared-sessions/{shareId}` and
`v1/code/shared-sessions:resolve`.
The iOS `1.261225.19` binary keeps all previously listed paths and adds channels
(`v1/code/channels` plus `/{channel_id}` config, members/membership, files, pull requests, usage,
private notices, mention suggestions, thread import, remote-control decisions), `v1/code/memory/*`,
`v1/code/hosted-memory/*`, `v1/code/notifications/*`, `v1/code/project-conversions`,
`v1/code/project-templates`, `v1/code/repository-trust`, `v1/code/github/*`,
`v1/code/device-screens`, `v1/code/chrome-use`, `v1/code/browser-allowed-sites`,
`v1/code/agent-proxy/environment-credentials`, `v1/code/triggers/{triggerId}/api-token|run`,
`v1/code/sessions/{id}/ping` and `v1/privacy-consents` (and `/check`).

iOS binary and runtime-capture facts:

- Runtime capture (2026-12-23, iOS `27.2.1`): cloud-session calls hit `claude.ai/v1/code/*` with
  `Cookie: sessionKey=…` (+ Cloudflare cookies), no `Authorization` header, `X-Client-Request-Id`
  UUIDs, `X-Expected-Account`, `Anthropic-Client-Capabilities` per endpoint, and exact UA
  `Claude/50433805564 CFNetwork/3896.200.61 Darwin/27.2.0`; form factor was absent on `/v1/code/*`.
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
`/v1/code/sessions/*`. Events also carry the VM's internal Claude Code `session_id` UUID. In a
session Kiteport created it differs from the native id Kiteport allocated, so `CloudQueryRunner`
replaces it in the messages it hands to the adapter; the event store keeps the original.

### Attachment mapping (Kiteport → cloud user content)

Kiteport serializes T3 attachments into cloud user-event content blocks (`CloudAttachments.ts`,
`CloudQueryRunner.ts`):

| T3 attachment                                                                                                     | Cloud block / behavior                                                                                                                                                                                               |
| ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Image `image/gif`, `image/jpeg`, `image/png`, `image/webp`                                                        | `{type:"image", source:{type:"base64", media_type, data}}` (up to T3's 10 MiB each / 80 MiB total upload limits; the host's 28 MiB Claude attachment budget can skip extras, which are reported in the text prompt). |
| Text-like file / large pasted text                                                                                | Inlined as a text block after the prompt text: up to 512 KiB per file and 1 MiB per message, truncated with a notice; non-UTF-8/binary files degrade to an explicit note.                                            |
| Office document with extracted text sidecar (`docx`, `xlsx`, `pptx`, `odt`, `ods`, `odp`, `rtf`, `epub`, `ipynb`) | Inlined extracted text as a text block up to the same caps.                                                                                                                                                          |
| PDF (`application/pdf`)                                                                                           | `document` blocks are ignored by the cloud worker, so Kiteport drops them and appends a text note saying PDFs are not supported yet (no extracted text).                                                             |
| Other/unknown files, unavailable or oversized files                                                               | No bytes sent; the prompt carries an honest `[Attached file "…" …]` note saying it is unavailable/not a text file/budget exhausted/truncated.                                                                        |

Local attachment paths are replaced with cloud-friendly markers (the cloud VM cannot read the host's
`attachmentsDir`). Only files directly inside T3's `attachmentsDir` are read; symlinks escaping it and
user-authored fake markers pointing elsewhere are rejected. Unsupported image MIME types fail before
the send in `ClaudeAdapter` (or with a clear `ClaudeCloudError` for direct client calls).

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

### Which prompt a turn answers (`user_message_uuids`, verified 2026-12-26)

Recorded with worker 2.1.354. Every prompt is stored as a `source: "client"` `user` event with its
`uuid`, whoever sent it, and the order of these events does not say when Claude read them. Worker
events name the prompts they answer in `user_message_uuids`:

- `system`/`init` names the prompt a turn starts with. A prompt sent while Claude writes text waits
  for the turn's `result` and gets its own `init`.
- A prompt sent while a tool runs joins the running turn: the next `system`/`status`
  (`status: "requesting"`) names both prompts, and no other `init` follows.
- `result` names the prompts again. `assistant` events name them only before the first tool result.
- Turns Claude starts by itself are expected to carry no uuids; that was not recorded.

### Session titles (`generate_session_title`, verified 2026-12-25)

Checked with the `cli-oauth` profile and `claude-sonnet-5-5`:

- Claude never titles a cloud session by itself; the title has to be asked for.
- `description` is the text to title. One user message works, and so does a longer
  `USER:`/`ASSISTANT:` digest.
- Asked while a turn runs, it was answered in 1 to 4 s and the turn finished normally. Asked between
  turns, it took 1 to 2 s. It adds no `user` or `assistant` event.
- `persist: true` returns a title too but leaves the session's own `title` as it was, even when that
  is empty. Only `PUT /v1/code/sessions/{id}` changes the title shown in the Claude apps.
- A session's VM disconnects about 5 minutes after its last activity: `status` stays `active` and
  `connection_status` becomes `disconnected`. A control request to such a session boots the VM again
  (answered after about 3.5 s), so check `connection_status` first when a request must not do that.
- When the account has reached its usage limit, the reply is a `success` with `{title: null}`.
- Not tested: other models, and a request sent before the first user message.

### Subagent events (observed 2026-12-23)

A cloud turn that spawns a `general-purpose` Agent subagent emits:

1. `assistant` with a `tool_use` named `Agent` (id = launch tool_use id).
2. `system` `task_started` with `task_id`, `tool_use_id`, `task_type:"local_agent"`, `subagent_type`,
   `description`, `prompt`, `run_id`, `spawn_depth`, `is_backgrounded`.
3. `user` prompt echo carrying `agent_id` (= `task_id`), `parent_tool_use_id` (= launch tool_use id),
   `subagent_type`, `task_description`.
4. Child `assistant`/`user` frames (tool_use/tool_result, thinking, text) with both `agent_id` and
   `parent_tool_use_id` while the child runs. A tiny child with no tool calls can emit no child
   assistant frame at all; its reply still appears in `task_notification.summary` and the parent
   `user` tool_result's `tool_use_result`.
5. `system` `task_updated {task_id, run_id, patch:{status, end_time,…}}` and
   `system` `task_notification {task_id, tool_use_id, status, summary, usage, run_id}`.
6. Parent `user` tool_result for the launch call with `tool_use_result` including `agentId`,
   `agentType`, `resolvedModel`, `status`, `content`, `usage`; the `resolvedModel` is the fallback
   model source when the child emitted no assistant frame.

`agent_id` equals the task id; the launch tool-use id is the child frames' `parent_tool_use_id`.
Resumed subagents can emit a `task_started` whose `tool_use_id` is the SendMessage call while child
frames still reference the original launch call.

### Token usage on `result` events

Checked 2026-12-25 with Claude Code 2.1.358 against a fake local Messages API, across two turns, a
resume, a fork and `/clear`; stored cloud events carry the same fields:

| Field                           | Covers                                                                                                                                                                                                                                               |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model_usage_since_last_result` | This turn's share of `modelUsage`, also right after a resume, fork or `/clear`. Not in the Agent SDK types.                                                                                                                                          |
| `modelUsage`, `total_cost_usd`  | Running total per model, subagents included (SDK types). A resumed session goes on from the saved total and a fork starts with its parent's, so adding results up counts turns again. `/clear` restarts it; a crash result can be empty (SDK types). |
| `usage`                         | This turn, main agent loop only: no subagents or compaction (SDK types).                                                                                                                                                                             |

A resume keeps the payload's `session_id`; `/clear` and a fork change it.

`costUSD` is an estimate at list prices; with `costBasis: "unknown"` it is a guess at another
model's price.

### Usage-limit mapping (`rate_limit_event` and session `rate_limit_info`)

Live `rate_limit_event` payloads carry `rate_limit_info.unifiedWindows.{five_hour,seven_day}` with
`utilization` as a **0–1 fraction**, `resetsAt` as **epoch seconds** and `status`
(`allowed`/`allowed_warning`/`rejected`). Older or partial payloads may only have top-level
`rateLimitType` / `utilization` / `resetsAt`, and session
`external_metadata.rate_limit_info` can repeat the active window (`rateLimitType`, `resetsAt`,
`status`) without a percentage. The provider snapshot maps them as follows:

- `unifiedWindows.five_hour` → window id `five_hour`, kind `session`, label `Session`,
  `windowDurationMins: 300`.
- `unifiedWindows.seven_day` → window id `seven_day`, kind `weekly`, label `Weekly`,
  `windowDurationMins: 10080`.
- `usedPercent` = `clamp(utilization * 100)`; `resetsAt` = ISO timestamp from epoch seconds.
- Checked-at is the event's `created_at` (or the metadata read time); no window without a numeric
  `utilization` is invented, and an empty cache reports `unavailable.reason: "probeFailed"`.
- `usageScopes`, overage flags, tokens, e-mails and session/account ids stay out of the snapshot.

The runtime caches windows in memory, seeds them from stored `rate_limit_event` rows and stored
session `external_metadata.rate_limit_info`, updates them immediately from live event pollers, and
re-reads `GET /v1/code/sessions/{id}` metadata at most once per 60 s (a user refresh skips the TTL).
Failed metadata reads keep the last windows and count against the TTL.

## Source / git behaviour observed live

- With `sources: [{type:"git_repository", url:"https://github.com/kiteport/kiteport",
  revision:"refs/heads/<branch>"}]` the VM logged `Cloning repository kiteport/kiteport` → completed
  in ~2 s, checked out `<branch>` and ran the agent there. Public clones work without the Claude
  GitHub App.
- `git push` from inside the VM failed with `remote: Claude doesn't have GitHub access to
  kiteport/kiteport for your organization. An org admin can install the Claude GitHub App…`. The
  cloud VM also installed a Stop hook that reminds the agent when commits are unpushed. Repos where
  the Claude GitHub App is installed (or `/web-setup` token connected) can be pushed to from the VM.
- With the app installed (verified live 2026-12-27), `outcomes` decides the branch. With `[]` the VM
  stays on the `revision` branch and pushes there. With
  `[{type:"git_repository", git_info:{type:"github", repo, branches:["<branch>"]}}]` Claude adds a
  random suffix, returns `<branch>-<suffix>` in `outcomes`, checks that out and pushes it instead.
  Neither limits pushes: both sessions could also push a third branch.
- `POST /v1/sessions` returns the sources and outcomes under `session_context`;
  `GET /v1/code/sessions/{id}` returns them under `config`. `external_metadata.current_branches` names
  the VM's current branch.
- Creating a session with `sources: []` gives an empty `/home/user` workspace; tools and Q&A work.

## Errors and rate limits

- Error envelope: `{type:"error", error:{type, message}, request_id}` (`authentication_error`,
  `permission_error`, `invalid_request_error`, `not_found_error`, `rate_limit_error`,
  `api_error`, `overloaded_error`). `429` carries `retry-after`; the gateway honours it and backs
  off exponentially with jitter.
- GETs retry; POSTs retry only when explicitly safe (event sends are deduped by `uuid`).
- `watch` returns 410 when the resume token is too old → re-list.

## Known unknowns / follow-ups

- Both mobile binaries are analyzed and verified live (iOS `1.261225.19` build `51886256829`, Android `1.261231.19` build/versionCode `26123119`):
  iOS cloud-session headers were captured from the running app on 2026-12-23 (Capabilities and
  `X-Client-Request-Id`/`X-Expected-Account` values decoded; Content-Width/Analytics/Request-Reason/
  hour-cycle were absent and stay omitted); Android's dynamic
  Capabilities/Content-Width/Analytics/Request-Reason/hour-cycle/`X-Client-Request-Id` headers
  are decoded by name/shape but omitted. Telemetry headers from the iOS capture stay omitted, and Kiteport's
  create body/plain-string message content still differ from the app's captured path.
- Both apps authenticate with a claude.ai `sessionKey` cookie (Android uses the `sessionKeyV2/V3/LC`
  family plus `sessionBinding`); Kiteport exchanges a logged-in browser profile for a Claude Code
  OAuth bearer instead and does not replay the app's `sessionKey`/device-bound proof directly.
- `events/stream` live `client_event` frames are parsed, persisted and reconnected in unit tests
  (with polling fallback); a live Kiteport thread capture over the stream path is still pending.
  Polling remains the reliable fallback (the iOS app itself uses `/events/stream`).
- iOS App Attest / Android Play Integrity and trusted-device enrollment are not implemented; live
  probes for both platforms succeeded without them, but organizations that require trusted devices
  would need the app's attestation flow.
- Whether the cloud worker accepts `apply_flag_settings` for effort on older cloud containers;
  accepted into the log, effect should be verified by model/effort output.
- Browser login alone now works: `kiteport login` saves a browser-derived OAuth grant in
  `~/.kiteport/oauth.json`; the live browser consent screen's exact button text is handled by
  clicking `/authorize|allow access|approve/i` and can fall back to a user click.
- Direct `mcp_call` control requests are refused at the events endpoint for the cloud-provided MCP
  servers (`claude-artifacts`, `claude-code-remote`) with `direct_execution_not_accepted`; only
  model-turn MCP tool calls and `mcp_status` work today. `mcp_read_resource` / `mcp_authenticate` /
  `mcp_oauth_callback_url` replies are wired in the runner but not exercised live beyond an error
  reply for a missing resource.
- VM push-back requires the Claude GitHub App (or connected GitHub token); without it, commits stay
  in the VM unless pulled via `claude --teleport` or copied.
- Terms note: Anthropic's legal page says developers may not collect, store or intermediate
  Claude.ai credentials or session tokens. Kiteport keeps credentials locally only; do not build a
  hosted multi-tenant credential service from it.
