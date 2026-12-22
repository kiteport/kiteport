# Security

Kiteport talks to Anthropic's Claude APIs with your own account credentials, and it runs a local
server that can control your projects. Please report vulnerabilities privately.

- **Email:** [security@kiteport.dev](mailto:security@kiteport.dev)
- **Please do not** open a public issue for anything that could expose credentials, pairing codes,
  browser-profile cookies or local files.
- Include the Kiteport version (`kiteport --version`), platform, and reproduction steps. Never paste
  tokens, cookies or full `~/.kiteport` contents; redact anything beginning with `sk-ant-`, `session_`
  or `cse_` as needed.

## Scope notes

- Kiteport stores its Claude session in `~/.kiteport/browser` and its own state in `~/.kiteport`.
  It never reads or writes `~/.t3` (the real T3 Code server's home).
- Kiteport is unofficial and not affiliated with T3 Tools, Inc. or Anthropic. Anthropic security
  reports about Anthropic's own services should go to Anthropic.
