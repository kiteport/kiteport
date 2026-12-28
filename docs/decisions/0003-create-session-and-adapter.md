# 0003 — Headless session creation via `POST /v1/sessions`; reuse ClaudeAdapter through a cloud query runner

**Status:** accepted (2026-12-22).

## Context

Prior art created cloud sessions through an interactive `claude --cloud` PTY, the claude.ai website,
or one-off routines. Live probing found a direct API path that works with the CLI OAuth bearer and
needs no TTY or browser.

## Decision

- **Create**: `POST /v1/sessions?beta=true` with `anthropic-beta: ccr-byoc-2025-07-29` and
  `{title, events: [], session_context: {sources, outcomes, model}, environment_id, tags}` →
  `session_<24>`, `environment_kind: anthropic_cloud`. Empty sources (`/home/user`) or a GitHub
  `git_repository` source both work.
- **Send/answer/stop**: `/v1/code/sessions/{id}/events` stream-json payloads; worker
  `control_request` (`can_use_tool` / `AskUserQuestion`) is answered with `control_response`;
  `interrupt` control request stops a running turn (verified ~1.5 s).
- **Provider adapter**: Kiteport registers a `ClaudeCloudDriver` (driverKind `claudeAgent`, the only
  built-in driver) whose lazy adapter is the upstream `ClaudeAdapter` unchanged. A custom
  `CloudQueryRunner` implements `ClaudeAgentSdkQueryRunner` over a cloud session: cloud event
  payloads are already SDK `stream-json` messages, so messages, thinking, tools, subagents, usage
  and results are mapped by the existing 18k-line adapter. Native session id ↔ cloud session id
  links persist in SQLite.
- **Controls**: `interrupt`, `set_model`, `set_permission_mode`, `apply_flag_settings` (effort),
  `stop_task`, `background_tasks` map to cloud control requests. Fork allocates a new native id
  (fresh cloud session). Rollback is declared off.

## Consequences

- Very small adapter surface to maintain; upstream adapter improvements arrive via rebase
  (amended 2026-12-28: via a merge of the next tag).
- Cloud events are message-complete (no token-level deltas); streaming cadence is poll-based.
- Subagent launch-tool and model lookups read the stored cloud event log (no local transcript
  files). MCP control requests (`mcp_status`, `mcp_reconnect`, `mcp_read_resource`,
  `list_permission_rules`, `mcp_call`) round-trip through cloud `control_request`/`control_response`
  events; the cloud events API rejects direct `mcp_call` for cloud-provided MCP servers
  (`direct_execution_not_accepted`), so `supportsDynamicToolCallbacks` is declared off while cloud
  turns still use those MCP tools and `mcp_status` reports them.
