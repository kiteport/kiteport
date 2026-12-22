# iOS requests send the identity headers decoded from the 1.261218.19 IPA; undecoded headers are omitted

Date: 2026-12-22 · Status: accepted

The user asked for the iOS app to be actually reverse-engineered and its requests emulated as closely
as possible. Static analysis of the decrypted Claude `1.261218.19` IPA (build `50433805564`) decoded
the identity headers the app attaches to Anthropic requests; the `ios` transport profile now sends
them and leaves out header names whose value formats were not decoded.

**Decision**

- Every `ios` request sends `Anthropic-Client-Platform: ios`, `anthropic-client-app:
  com.anthropic.claude`, `anthropic-client-version` (`1.261218.19`), `anthropic-client-build`
  (`50433805564`), `anthropic-client-os-version` (emulated `26.2`), `anthropic-client-form-factor`
  (`phone`; `tablet`/`computer` configurable), `anthropic-device-id` (persisted UUID) and
  `anthropic-client-timezone` (IANA timezone), with the iOS User-Agent/Accept-Language.
- Known-but-undecoded header names (`Anthropic-Client-Capabilities`, `Content-Width`, `Analytics`,
  `Request-Reason`, `anthropic-client-hour-cycle`, `X-Client-Request-Id`) are deliberately not sent
  until their value formats are captured or decoded.
- Header facts and artifact locations are documented in `docs/mobile-transport.md`.

**Rejected**

- Keeping the pre-RE header set (platform/app/version/device-id only): misses Build, OS-Version,
  Form-Factor and timezone that the real app sends.
- Sending guessed values for the undecoded headers: fabricated values may look less authentic than
  omission and would need retraction once decoded.
- Switching API auth to the app's `sessionKey` cookie at the same time: the CLI OAuth bearer is
  already live-verified; `sessionKey` auth is a separate open task.

**Reopen if** runtime capture of the running app (or a new app version) shows different/additional
header values or auth details.
