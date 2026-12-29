# Operations

## Install / first run

```sh
npx kiteport up          # interactive: login check, cloud environment and network pickers, service install, pairing
npx kiteport pair        # print pairing URL + t3code://pair link + QR at any time
```

What `kiteport up` does:

1. **Login check** — reads the Claude Code CLI OAuth login (macOS keychain `Claude Code-credentials`
   or `~/.claude/.credentials.json`) and the account record from `~/.claude.json`. If no valid login
   is found and a browser is available, it opens claude.ai/code in the persistent profile
   (`~/.kiteport/browser`), then completes Claude Code's OAuth authorization in that browser session
   and saves the browser-derived token grant (with account e-mail/plan/org) to
   `~/.kiteport/oauth.json` (0600). Precedence: `KITEPORT_CLAUDE_ACCESS_TOKEN` env override → valid
   CLI login → valid browser-derived login. Kiteport refreshes its own browser token on use and
   leaves the CLI login alone.
2. **Cloud environment** — lists `GET /v1/environments` (beta `environments-2025-11-01`) and picks
   `--environment <id>`, the only active environment, or asks. The environment picked before is the
   default answer, and with `--yes` or no terminal it stays. If it was archived or deleted, or belongs
   to another Claude account, the first active one takes its place and the output says so. If the
   list fails to load, nothing changes. The pick is stored in
   `~/.kiteport/cloud/state.sqlite` (`default-environment-id`) after the last question of step 3.
   `KITEPORT_ENVIRONMENT_ID` overrides it.
3. **Service** — reuses T3's launcher-based installer with Kiteport identity
   (`dev.kiteport.server` launchd label / `kiteport.service` systemd unit / `Kiteport` task). Extra
   options: `--port 3774`, `--lan` / `--no-lan`, `--connect` / `--no-connect` (see
   [T3 Connect](#t3-connect)), `--yes`, `--no-browser`.
   In a terminal, it shows the picker of `t3 up`: "Allow connections through:" T3 Connect and Local
   network. With no service installed it starts with T3 Connect ticked, otherwise with the current
   setup. Then it asks before it restarts or updates an installed service: T3 Code cuts off the turns
   that are running, but their cloud sessions go on. Ctrl+C in the picker, or "no" to the restart,
   changes nothing and ends the command. One question can come later: if the running server cannot
   turn T3 Connect off, "no" to that restart leaves it on until the service restarts.
   With `--yes`, a LAN or T3 Connect flag, or no terminal, there is no picker: the first setup turns
   LAN on and leaves T3 Connect off, unless a flag says otherwise. After that, a route without a flag
   stays as it is, LAN by `KITEPORT_LAN` in `service.env` even if the service was removed in between.
   If the first setup was `kiteport service install` or `kiteport connect` instead, LAN is off until
   you pick it or pass `--lan`. `--yes` and a missing terminal also skip the restart question.
   With a service installed already, `--port` restarts it if it listens on another port. If that port
   is taken, nothing changes. If the server does not answer there within about 25 seconds, the service
   goes back to the old port, except when the same run also updated it: its first start can take longer.
   With LAN and T3 Connect both off the service listens on localhost only, unless `KITEPORT_HOST`
   overrides it. That is enough for the T3 Code app on the same machine.
4. **Pairing** — waits about 25 seconds for `/.well-known/t3/environment` at the `origin` in
   `~/.kiteport/userdata/server-runtime.json` (`http://127.0.0.1:<port>`, or the address in
   `KITEPORT_HOST`), then prints the pairing URL, app link and QR (same as `kiteport pair`). If the
   server does not answer or gives no pairing code, `kiteport up` says so and exits with code 1.

The pairing URL is LAN or loopback depending on the LAN setting and how the server was reached.
`kiteport pair` has no JSON output. Scripts can run `npx kiteport auth pairing create --json`, which
prints the one-time code as `credential`; add `--base-url <url>` to also get a ready `pairUrl`.
Unlike `pair`, it does not look for a running server, so for a server with a custom data home pass
the same `--base-dir` (or `KITEPORT_HOME`). A code from another home is not valid on that server.

## Commands

| Command                                                                                                      | Purpose                                                                                                    |
| ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `kiteport up [--environment id] [--port n] [--lan/--no-lan] [--connect/--no-connect] [--yes] [--no-browser]` | First-time setup + service install + pairing                                                               |
| `kiteport pair [--base-dir dir]`                                                                             | Mint a one-time pairing code on the running server                                                         |
| `kiteport serve [--port n] [--base-dir dir] [--lan] [--no-browser]`                                          | Run the environment in the foreground                                                                      |
| `kiteport login [--no-browser]` / `kiteport logout`                                                          | Browser login + Claude API authorization / clear Kiteport's stored browser login, oauth grant and env pick |
| `kiteport status [--json] [--api-stats]`                                                                     | Login, cloud environment, transport, poll profile, server, service, access, request stats                  |
| `kiteport doctor [--json]`                                                                                   | Checks: login, Claude API reachability, cloud environment, service, server port, real T3 on 3773, state DB |
| `kiteport service install\|status\|restart\|uninstall\|update`                                               | Background service management                                                                              |
| `kiteport update`                                                                                            | Download the newest Kiteport release and switch to it (launcher + service)                                 |
| `kiteport probe [--keep] [--json] [--prompt …] [--model …]`                                                  | Create one tiny cloud session, stream it, archive it, print request counts                                 |
| `kiteport cleanup [--dry-run]`                                                                               | Archive Kiteport-created cloud sessions recorded on this machine                                           |
| `kiteport uninstall`                                                                                         | Remove service, launchers and runtime versions (keeps `~/.kiteport/userdata` projects/threads/settings)    |
| `kiteport connect …`                                                                                         | T3 Connect link commands (upstream); see [T3 Connect](#t3-connect)                                         |

## Files and paths (`~/.kiteport` by default, override with `KITEPORT_HOME` / `--base-dir`)

```
~/.kiteport/
  userdata/statev2.sqlite     T3 orchestration state (projects, threads, sessions)
  userdata/environment-id     stable environment UUID shown to the app
  userdata/logs/              server + boot-service logs
  worktrees/                  per-thread git worktrees created by T3
  cloud/state.sqlite          Kiteport store: cloud session links, event log, cursors, default environment
  cloud/requests.log          bounded JSONL request log (status --api-stats)
  device-id                   random UUID sent as anthropic-device-id (0600)
  browser/                    persistent Playwright profile for claude.ai (0700)
  oauth.json                  browser-derived Claude OAuth token grant + account profile (0600)
  runtime/versions/<v>/kiteport   downloaded runtime (launcher/service)
  runtime/launcher/kiteport   service launcher copy
  service.env                 service environment (e.g. KITEPORT_PORT, KITEPORT_LAN)
```

Logs: `~/.kiteport/userdata/logs/boot-service.log` (service stdout/stderr), provider events under
`~/.kiteport/userdata/logs/provider/`, request log `~/.kiteport/cloud/requests.log`.

## Environment variables

| Variable                       | Default                               | Meaning                                                   |
| ------------------------------ | ------------------------------------- | --------------------------------------------------------- |
| `KITEPORT_PORT`                | `3774`                                | HTTP/WS port                                              |
| `KITEPORT_HOST`                | `127.0.0.1` (0.0.0.0 with `--lan`)    | Bind host                                                 |
| `KITEPORT_HOME`                | `~/.kiteport`                         | Data home                                                 |
| `KITEPORT_LAN`                 | default `false`; set by `kiteport up` | LAN/tailnet listeners                                     |
| `KITEPORT_LABEL`               | `Kiteport`                            | Environment label (`hostname` restores the machine label) |
| `KITEPORT_ENVIRONMENT_ID`      | stored pick / first active            | Claude cloud environment for new sessions                 |
| `KITEPORT_MODEL`               | `claude-sonnet-5-5`                   | Default cloud model when T3 does not supply one           |
| `KITEPORT_TRANSPORT`           | `auto` (→ `cli-oauth`)                | `auto`, `ios`, `android`, `cli-oauth`                     |
| `KITEPORT_POLL_PROFILE`        | `polite`                              | `polite`, `balanced`, `fast`                              |
| `KITEPORT_SESSION_SCOPE`       | `shared`                              | `owned`: no requests for idle threads (see below)         |
| `KITEPORT_BROWSER_CHANNEL`     | auto (`chrome`)                       | Playwright channel for the login profile                  |
| `KITEPORT_CHROMIUM_PATH`       | —                                     | Explicit Chromium executable for the login profile        |
| `KITEPORT_RELEASE_BASE_URL`    | GitHub Releases                       | Override release download base                            |
| `KITEPORT_CLAUDE_ACCESS_TOKEN` | —                                     | CI/probe override for the Claude bearer (never logged)    |
| `KITEPORT_CLAUDE_ORG_UUID`     | —                                     | Org UUID paired with the token override                   |
| `KITEPORT_LOG_LEVEL`           | `info`                                | Server log level                                          |

Set `KITEPORT_SESSION_SCOPE=owned` in `service.env` when only Kiteport uses the Claude account, then
restart the service. Idle threads stop following Claude and refresh when you send, open, focus or
reconnect; active runs are followed to the end. Details are in `docs/api-etiquette.md`.
`kiteport status` shows the scope and poll profile the service is configured with: `service.env`
first, then the shell's environment.

An unsupported `KITEPORT_TRANSPORT`, including `web` (removed after `1.0.2`), falls back to `auto`.
Kiteport says so on stderr, which for the service is `boot-service.log`.

Usage analytics are off until you turn them on (upstream: on, at its Minimal level). The events go to
T3 Tools at `ingest.t3.codes`. To send them, raise the level of this server in T3 Code under
**Settings → General → Privacy & telemetry**, or set `T3CODE_TELEMETRY_ENABLED=true` in `service.env`;
`DO_NOT_TRACK=1` still wins. T3 Code never raises a server without asking, but choosing **Full** there
offers to raise every connected one that is off. `0.1.17-kiteport.0` was released with them on; on that
version set `T3CODE_TELEMETRY_ENABLED=false`. Relay connection traces are never sent:
Kiteport builds contain no trace endpoint or token.

Inherited `T3CODE_*` variables are ignored for Kiteport's own documented defaults; some upstream
feature flags still read `T3CODE_*` (e.g. `T3CODE_PROVIDER_COMMIT_BATCHING`). T3 Connect uses the
public relay identifiers baked in from `.env.example` (`T3CODE_CLERK_*`, `T3CODE_RELAY_URL`); the
same variables in the environment override them.

## T3 Connect

T3 Connect makes Kiteport reachable from your other devices without a pairing code or an open port.
It uses T3's relay, your T3 account and a Cloudflare tunnel. In a first setup the picker of
`kiteport up` starts with it ticked, so Enter goes on to the sign-in; nothing turns it on without one.
You can also use a flag:

```sh
npx kiteport up --connect --no-browser   # prints a sign-in URL and code; approve on any device
kiteport connect status                  # is it reachable from other devices?
kiteport connect unlink                  # turn it off, keep the sign-in
kiteport connect logout                  # turn it off and sign out
```

Devices signed in to the same T3 account then list an environment called `Kiteport` by themselves.

Verified on 2026-12-27 on macOS arm64, next to a real T3 Code 0.1.18 service with its own T3 Connect
link on the same machine:

- A device-code sign-in linked a scratch home through the relay. The T3 Code desktop app (macOS) and
  the iOS app each connected without a pairing code, and a message sent from the iPhone got its reply
  from a new Claude cloud session.
- The relay accepted Kiteport as another host on the account; nothing was refused.
- The link survives `kiteport service restart` and running `kiteport up` again, unless you untick it.
  `--no-connect`, `connect unlink` and `connect logout` also turn it off. The desktop app came back
  by itself about 3 minutes after a restart; apps wait up to 5 minutes between attempts.
- With T3 Connect off, pairing works on localhost and, with LAN on, over the LAN address.

Since T3 Code 0.1.18, a server with T3 Connect on also accepts direct connections from private
addresses (your LAN or tailnet), **even after `--no-lan`**: a device on the same network then skips
the relay. The same sign-in applies, and connections from public addresses are closed. To keep the
server on localhost only, set `KITEPORT_HOST=127.0.0.1` in `service.env` and restart the service.

The app part ran on the published 1.1.2 with the values from `.env.example` in its environment. The
service, restart, `up --connect` and pairing parts ran on an executable built with this fix, installed
through the npm launcher.

What to expect:

- **Releases up to 1.1.2 have no T3 Connect.** They were built without the public relay values, so
  `kiteport connect` says it is unavailable. Run `kiteport update` first.
- After a first link the server waits up to 30 seconds before it contacts the relay. A service restart
  was reachable again in about 2 seconds.
- Unlinking and linking again creates a new tunnel behind the same address. `connect status` switched
  between reachable and "Cloudflare has no live connection from this machine for the tunnel" for about
  a minute, then stayed reachable. The same message can appear once in `boot-service.log` right after
  a start. Wait a minute before you follow its advice to restart.
- `connect logout` can say that the running server could not stop its tunnel while an app is still
  connected. It waits 5 seconds; in our check the tunnel had stopped right after that.
- A free T3 account can link 3 host machines
  ([upstream docs](./user/remote-access.md#more-machines-with-t3-chat)), and Kiteport counts as one
  even when T3 Code on the same machine is linked too. If the relay refuses the link
  (`environment_link_limit_exceeded`), deregister a host you no longer use, or pair over the LAN with
  `kiteport up --lan` and `kiteport pair`. We did not reach the limit in this check.

## Running next to a real T3 Code server

Real `t3` on 3773 + `~/.t3` and Kiteport on 3774 + `~/.kiteport` are independent: different port,
home, service unit, runtime cache, environment id and label. Verified on 2026-12-22 with the real
t3 0.1.17 server on 3773 still answering `GET /.well-known/t3/environment` while Kiteport ran on 3774. `kiteport doctor` reports whether a real T3 server is running on 3773. Both can be added to
the T3 Code app as separate environments.

### Names that 1.1.2 and older shared with T3 Code

Newer versions use only their own names. What they do with the old ones:

| Old name                                  | Now                        | Moves when                                                                            | Kiteport's own if                                                   |
| ----------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Windows task `t3code-<domain>-<user>`     | `kiteport-<domain>-<user>` | the new version's launcher starts, or its `service install` or `service restart` runs | it starts `kiteport.exe`                                            |
| systemd drop-ins `90-t3code-protect.conf` | `90-kiteport-protect.conf` | `kiteport service protect` (needs sudo, so no update does it)                         | there is one in `kiteport.service.d` and none in `t3code.service.d` |
| `~/.t3/device` on SSH device hosts        | `~/.kiteport/device`       | devices on the host start or stop                                                     | `hosts/<owner>`, a hash of this environment and host                |

Anything else with an old name is left alone. `protect` and `protect --undo` list drop-ins they
cannot attribute. If both products have a drop-in beside their own service, Kiteport removes only that
one of its own and leaves the shared ones to T3 Code.

- **From 1.1.2 or older, the app's Update button does not move the Windows task.** The server is
  updated, but the old launcher keeps running and cannot move its own task. Run
  `kiteport service install` once; `kiteport service status` asks for it. `kiteport update` starts the
  new launcher, which moves the task. If you postpone the restart, the task moves with the restart.
- **1.1.2 or older replaces T3 Code's Windows task whenever it installs or updates**, also when its
  `kiteport update` installs a newer version, since the old code does that. If T3 Code's service was
  installed after Kiteport, update with the new version's code instead:
  `npx kiteport@latest service install`. Kiteport cannot restore a task that was replaced: run
  `t3 service install`.
- `kiteport service protect --undo` of 1.1.2 or older may have removed T3 Code's drop-ins. Run
  `t3 service protect` again. The same helps if T3 Code's `protect` was interrupted right after its `sudo`
  step: its files then look like those of an old Kiteport, and Kiteport can remove them. In reverse, `t3 service protect --undo` removes drop-ins that still
  have the old name.
- Device tools that Kiteport installed in `~/.t3/device/tools` stay, since T3 Code uses that folder.

### Checking the Linux service in a temporary VM

Done on 2026-12-28 for #98, on an Apple Silicon Mac with [Lima](https://lima-vm.io) and the real
`t3` 0.1.18 beside Kiteport.

- Run Lima from its release tarball with `LIMA_HOME` set to a short path (socket paths have a length
  limit). Then nothing gets installed, and cleaning up is `limactl delete`, `limactl prune` and two
  folders.
- Set `mounts: []` and ignore every port in `portForwards`. By default Lima shares your home folder
  and forwards 3773 and 3774 to the Mac, where a real T3 Code may run.
- `build-exe` for Linux arm64 works only on Linux arm64, so build in a second VM from the pushed branch
  and copy only the archive to the test VM. Serve it there as `v<version>/` with `SHA256SUMS` and set
  `KITEPORT_RELEASE_BASE_URL`.
- Keep a stopped VM with `t3` and the last released Kiteport, and `limactl clone` it for each run.

## Updating

- `kiteport update` uses the upstream pinned-runtime flow: resolves the newest stable release via
  the GitHub releases of `kiteport/kiteport` (assets `kiteport-<version>-<platformKey>.tar.gz` /
  `.zip` and `SHA256SUMS`), installs it under `runtime/versions/<version>/kiteport`, preflights and
  switches the launcher/service. `KITEPORT_RELEASE_BASE_URL` overrides the download base (tests).
- The T3 Code app's Update button: the server advertises `npmReleaseLookup` (and `serverSelfUpdate`
  when launched by the Kiteport service launcher); `server.getNpmRelease` looks up the npm package
  **`kiteport`** through npm's configured registry (the server environment, e.g.
  `npm_config_registry` in `service.env`); `server.updateServer` stages the release and restarts via
  the launcher. Kiteport has its own semver (`1.0.0`); the T3 base is `t3codeBase` in
  `apps/server/package.json` (see `docs/decisions/0006-packaging-updates-and-identity.md`, "Version
  numbering"). The app's button only offers a Kiteport release when the app has its own update and
  its Local environment is off, so **`kiteport update` is the supported path**. Verified 2026-12-23
  in the real T3 Code (Beta) 0.1.17 app against a scratch service, with a mock desktop feed and the
  old scheme: Update everything called `server.getNpmRelease`, staged `0.1.18-kiteport.0` through
  `server.updateServer`, restarted the service on it and the app reconnected.
- **Releases**: `v1.0.0` (2026-12-24) is the first with Kiteport's own numbering; the only earlier one
  is `v0.1.17-kiteport.0`. A plain `kiteport update` from that release to `1.0.0` was verified on macOS
  arm64, without a background service.

For a source checkout, pre-create the pinned runtime under the base dir (default `~/.kiteport`; with
`--base-dir <scratch>` use `<scratch>/runtime/versions/`):

```sh
version=1.0.0   # apps/server/package.json version
base="${KITEPORT_HOME:-$HOME/.kiteport}"   # or the scratch --base-dir you pass to service install/up
dir="$base/runtime/versions/$version"
mkdir -p "$dir"
cat > "$dir/kiteport" <<EOF
#!/bin/sh
exec node /absolute/path/to/kiteport/apps/server/src/bin.ts "\$@"
EOF
chmod +x "$dir/kiteport"
printf '%s\n' "$version" > "$dir/.install-complete"
```

`service install`/`up` treats the runtime as installed only when that executable exists and
`.install-complete` trims to exactly `<version>`; it then runs the service preflight
(`kiteport __service-preflight --database-path … --launcher-protocol …`) through the wrapper and
requires JSON with `status: "ready"`, matching `version` and the launcher protocol. The wrapper must
therefore forward all arguments to the server CLI (Node 26 runs `apps/server/src/bin.ts` directly).

To exercise the real app's Update button without publishing a release:

- Serve a staged newer release (e.g. `1.0.1`, archive + `SHA256SUMS`) under
  `KITEPORT_RELEASE_BASE_URL`, and point npm at a local registry via `npm_config_registry` in
  `service.env`. The registry needs a `kiteport` packument with `dist-tags.latest` and
  `versions[<v>].kiteport.databaseMigration` set so `npm view kiteport@latest version kiteport`
  returns the staged version and `server.getNpmRelease` finds it.
- Launch `/Applications/T3 Code (Beta).app` with a scratch `T3CODE_HOME`, Local environment off,
  paired to the scratch service. Run it with `T3CODE_DESKTOP_MOCK_UPDATES=true` and
  `T3CODE_DESKTOP_MOCK_UPDATE_SERVER_PORT=<port>` serving `latest-mac.yml` (and a zip, which may
  404 if only the server update is checked) for the staged version. After the startup update check
  (~15 s), the app shows the Update everything button, calls `server.getNpmRelease` in the confirm
  dialog, and its Update button restarts the Kiteport service on the staged release and reconnects.
  Offer a plain T3 version (e.g. `0.1.18`) in the mock desktop feed, as the real one does; the
  2026-12-23 run offered a Kiteport version there, which hid that the app requests T3's version.

## Releasing

1. `main` must contain the release commit and `apps/server/package.json` must carry the release
   version (own semver; `scripts/kiteport-launcher/build.mjs` uses the same version). `t3codeBase`
   there names the T3 base and goes into the release notes.
2. **One-time npm bootstrap.** npm cannot attach a trusted publisher to a package name that has
   never been published. Before the first tag, create the `kiteport` package once from your machine
   with your npm login and 2FA:

   ```sh
   node scripts/kiteport-launcher/build.mjs --version 0.0.0 --output-dir tmp/npm-bootstrap
   (cd tmp/npm-bootstrap/kiteport && npm publish --access public)
   ```

   Then on npmjs.com → `kiteport` → Settings → Trusted publishing add GitHub Actions with
   organization/user `kiteport`, repository `kiteport`, workflow filename `kiteport-release.yml`,
   environment blank, and **allow `npm publish`** (new connections only allow `npm stage publish`
   by default and expire after 2 days if unused). After that, release workflows publish via OIDC
   with provenance and need no npm token.

3. Push tag `v<version>`, one release at a time (npm `latest` goes to whichever run publishes
   last). The daily sentinel does this itself for its own patch releases.
   `.github/workflows/kiteport-release.yml` builds the web client/server bundle once, then on native runners for darwin-arm64, linux-x64,
   linux-arm64, win32-x64 and win32-arm64 builds the resource monitor, single executable and
   archive, smoke-tests each archive (`--version`, `connect` and a live `serve`), creates the GitHub Release
   with `SHA256SUMS`, and stages/publishes `kiteport@<version>` to npm via trusted publishing.
   If a build job ends as cancelled with "The job was not acquired by Runner", GitHub had no runner
   free and nothing was published: `gh run rerun <run-id> --failed -R kiteport/kiteport` finishes the
   same tag. npm can take a few minutes to list the version after the publish step succeeds.
   Both build jobs copy `.env.example` to `.env`, which is how the public T3 Connect values get into
   the web client and the executables. The release fails if either lacks them. To build with T3
   Connect locally, make the same copy first; `.env` is gitignored.
4. Verify the published paths:
   - On a clean home (`KITEPORT_HOME` in a scratch dir, unused port), `npx kiteport up` downloads
     the runtime, installs the service and prints a working pairing link.
   - `kiteport update` switches to a staged newer release: publish or serve
     `1.0.1` assets under `KITEPORT_RELEASE_BASE_URL`, then run
     `kiteport update 1.0.1 --yes` and confirm the launcher/service restarts on it.
   - The T3 Code app's Update button stages a newer release via `server.getNpmRelease` /
     `server.updateServer` and reconnects, within the limits under "Updating" (which also has the
     local mock-registry/mock-update-feed recipe).

## GitHub Actions: Kiteport workflows, secrets and variables

Kiteport's own workflows are `.github/workflows/kiteport-ci.yml` (upstream diff policy + Claude Cloud
client tests + live protocol E2E when `KITEPORT_CLAUDE_ACCESS_TOKEN` is set, plus a parallel job that
builds the web client and server bundle the way a release does, on push/PR) and
`kiteport-release.yml` (tag `v*`: builds, smoke-tests and archives 5 platforms, writes SHA256SUMS,
creates the GitHub Release and publishes npm via trusted publishing). The CI protocol E2E step is
`node scripts/kiteport/e2e.ts`; it skips clearly when no Claude credentials are configured. The
daily compatibility sentinel is not a GitHub Actions workflow; it runs in T3 Code (see below).
Inherited upstream T3 workflows remain in `.github/workflows/` for reference but are neutralised to
manual `workflow_dispatch` only: upstream jobs target Blacksmith runners, `t3` package filters and
upstream secrets, so they would queue or fail on this repo.

| Kind   | Name                           | Used by                    | Notes                                                                                                                  |
| ------ | ------------------------------ | -------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Secret | `KITEPORT_CLAUDE_ACCESS_TOKEN` | `kiteport-ci.yml` E2E step | Claude OAuth bearer for CI; optional env override read by `packages/claude-cloud/src/oauth.ts`. Step skips when unset. |
| Secret | `KITEPORT_CLAUDE_ORG_UUID`     | same                       | Organization UUID paired with the token.                                                                               |

## T3 Code compatibility sentinel (local scheduled task)

The daily sentinel runs as one **T3 Code scheduled task** on the always-on Mac, not as a scheduled
GitHub Actions workflow. It has two tracks, both defined in
[`scripts/kiteport/compat-agent-prompt.md`](../scripts/kiteport/compat-agent-prompt.md):

1. **Upstream T3 Code check**: finds the newest stable `pingdotgg/t3code` release tag; if it is newer
   than `scripts/kiteport/upstream-policy.json`'s `baseTag`, merges it into a branch, updates the
   policy/docs/touched files, runs checks, and opens a PR (or an issue on conflict). Nightlies are
   never promoted, and the sentinel never lands this PR. Once a human has tested it, it goes onto
   `main` with an ordinary push, not with the merge button
   ([how](./upstream-sync.md#landing-a-bump)).
2. **Claude Cloud probe + mobile app RE**: runs one tiny Claude Cloud session through Kiteport's
   client and archives it, checks AI drift against the golden fixtures, compares App Store / Google
   Play app versions with the fixtures, downloads the latest IPA/APK outside git, reverse-engineers
   changed binaries, updates fixtures/transport/docs, runs tests, and opens a PR for changes. When
   the live checks and CI pass, the sentinel merges that PR itself and releases it as the next patch
   version (see
   [the decision](./decisions/2026-12-24-sentinel-merges-and-releases.md)). No changes, no release.

The task lives in T3 Code's own state on this Mac. The repo records everything needed to recreate it:

| Setting        | Value                                                                                                                                  |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Title          | `Kiteport compatibility sentinel`                                                                                                      |
| Project        | `kiteport` (`~/kiteport`)                                                                                                              |
| Schedule       | Daily at `06:17` local time (T3 server time zone; fixed-time slot)                                                                     |
| Destination    | New thread each run (new worktree from `origin/main`)                                                                                  |
| Model          | `xiurouter/deepseek-v4.1-flash-1214-uncensored` (high effort or newer DeepSeek)                                                        |
| Runtime mode   | `full-access`                                                                                                                          |
| Task prompt    | "You are the Kiteport compatibility sentinel. In this worktree, read and follow `scripts/kiteport/compat-agent-prompt.md` end to end." |
| Credentials    | Local Claude Code login (keychain / `~/.kiteport/oauth.json`) and local `gh` auth                                                      |
| Reports        | `~/kiteport/tmp/sentinel/<YYYY-MM-DD>/` (outside git)                                                                                  |
| Mobile storage | `~/kiteport/tmp/mobile-apps/` (gitignored), archived to NAS `data/kiteport/mobile-apps/`                                               |

No GitHub repository secrets are needed for the sentinel. Recreate it after a Mac rebuild in
**T3 Code → Settings → Scheduled tasks** (or ask an agent in T3 Code to create the task), using the
settings above; the prompt stays in git, so edits to `scripts/kiteport/compat-agent-prompt.md` take
effect on the next run. Run it manually with **Run now** in settings or `run_scheduled_task_now`.

The Mac and T3 Code must be running at the scheduled time (a fixed-time slot missed by more than 10
minutes is skipped, not replayed). If the local Claude login expires, re-run `kiteport login` (or
`claude`) or refresh `~/.kiteport/oauth.json`. The probe downloads the IPA from the direct
`decrypt.stream` mirror; `decrypt.day` is Turnstile-gated and is not used.

## Troubleshooting

| Symptom                                               | Fix                                                                                                                                                 |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `No Claude login found` / 401                         | Run `kiteport login` (browser sign-in + API authorization), or log in with `claude` (Claude Code CLI). `kiteport status` shows login source/expiry. |
| No cloud environments                                 | Enable Claude Code cloud sessions on claude.ai/code, then `kiteport up --environment env_…`.                                                        |
| Pairing says no running server                        | `kiteport service status` / `kiteport service restart`; check `boot-service.log`.                                                                   |
| Service exits with "runtime is missing or incomplete" | The pinned runtime download failed; run `kiteport service install` again or `kiteport update`.                                                      |
| Cloud VM cannot push                                  | Install the Claude GitHub App on the repo or connect a GitHub token with `/web-setup` on claude.ai/code.                                            |
| 429 / slow API                                        | `kiteport status --api-stats`; keep `KITEPORT_POLL_PROFILE=polite`.                                                                                 |
| Reset                                                 | `kiteport logout` (browser profile + `oauth.json` + env pick), delete `~/.kiteport/browser` for a fresh login, delete `~/.kiteport` to start over.  |
