# iOS requests send the runtime-captured client headers; telemetry and sessionKey auth stay omitted

Date: 2026-12-22 (amended 2026-12-24 from the 2026-12-23 runtime capture) · Status: accepted

The user asked for the iOS app to be actually reverse-engineered and its requests emulated as closely
as possible. Static analysis of the decrypted Claude `1.261221.19` IPA (build `50957381539`; the
prior `1.261218.19` IPA/build `50433805564` had the same header set) decoded the identity headers the
app attaches to Anthropic requests. A live Proxyman capture of the App Store app (`1.261218.19`,
build `50433805564`) on iOS `27.2.1` (2026-12-23) then decoded the remaining values and corrected two
guesses: the User-Agent uses the build number with real CFNetwork/Darwin versions, and form factor is
absent on cloud-session requests.

**Decision**

- Every `ios` request sends the captured identity headers: `x-client-request-id` (fresh UUID per
  request), `anthropic-client-version` (`1.261221.19`), `User-Agent`
  (`Claude/50957381539 CFNetwork/3896.200.61 Darwin/27.2.0`; build substituted into the captured
  `Claude/<build> ...` form, captured with build `50433805564`), `x-expected-account` (account UUID
  when known), `anthropic-client-timezone` (IANA timezone), `anthropic-client-app:
  com.anthropic.claude`, `anthropic-device-id` (persisted UUID), `anthropic-client-build`
  (`50957381539`), `Accept-Language: en-PL, pl-PL;q=0.9`, `anthropic-client-capabilities`
  (representative watch/create list: `artifacts_newest_first_v1,long_server_rows_v1,
  message_sender_v1,no_record_plans_v1,session_end_code_v1,voice_device_lock_v1`),
  `anthropic-client-os-version` (`27.2.1`) and `anthropic-client-platform: ios`.
- `anthropic-client-form-factor` is omitted by default (the captured `/v1/code/*` requests did not
  send it; only `/api/.../experiences` sent `phone`) but can still be passed explicitly.
- The profile keeps the captured relative header order for the headers it owns.
- Headers absent from every captured cloud-session request (`Anthropic-Client-Content-Width`,
  `-Analytics`, `-Request-Reason`, `anthropic-client-hour-cycle`) and Datadog telemetry headers
  (`traceparent`/`tracestate`/`baggage`/`x-datadog-*`) stay omitted rather than guessed.
- Endpoint/body differences from the real app are recorded as derived facts (it uses `claude.ai`
  with the `sessionKey` cookie, `POST /v1/code/sessions` with `config`/`idempotency_key`/
  `product_surface` and plain-string user content); Kiteport retains its verified `api.anthropic.com`
  CLI-bearer path (`POST /v1/sessions?beta=true`, content blocks).
- Header facts, runtime-capture facts and artifact locations are documented in
  `docs/mobile-transport.md` and `docs/claude-cloud-protocol.md`.

**Rejected**

- Keeping the pre-capture header set (no capabilities/request-id/expected-account, guessed UA/OS):
  it did not match real traffic.
- Sending guessed values for headers that were absent from the capture: fabricated telemetry looks
  less authentic than omission.
- Switching API auth to the app's `sessionKey` cookie or replacing the verified create path in the
  same change: auth is a separate open task; the live probe must keep working.

**Reopen if** a future app version or a deeper capture shows different/additional header values, or
when sessionKey auth / the iOS create body is implemented.
