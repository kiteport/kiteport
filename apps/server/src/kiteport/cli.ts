// oxlint-disable effecttsgo/global-json-in-effect, effecttsgo/global-timers, effecttsgo/global-date, effecttsgo/global-date-in-effect, effecttsgo/global-fetch, effecttsgo/process-env-in-effect, effecttsgo/node-builtin-import -- CLI commands are thin scripts over plain async helpers and read process.env directly
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeReadlinePromises from "node:readline/promises";

import { browserOAuthCredentialsPath } from "@kiteport/claude-cloud";
import { PortSchema } from "@t3tools/contracts/baseSchemas";
import * as NetService from "@t3tools/shared/Net";
import { isWildcardHost } from "@t3tools/shared/hostClassification";
import { buildPairingAppLink } from "@t3tools/shared/remote";
import * as CliError from "effect/cli/CliError";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "../cli/config.ts";
import * as CliService from "../cli/service.ts";
import { runCloudCommand } from "../cli/connect.ts";
import { printJson, reportThreadErrors, resolveProject, withThreadTools } from "../cli/thread.ts";
import { interactiveTerminal, readSetup, setUp } from "../cli/up.ts";
import * as ServerConfig from "../config.ts";
import { readServiceEnvironment } from "../serviceLauncher.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { runBrowserLogin, type BrowserLoginResult } from "./browserLogin.ts";
import {
  getCloudRuntime,
  readKiteportRuntimeConfig,
  savedEnvironmentId,
  summarizeRequestLog,
} from "./CloudRuntime.ts";

const KITEPORT_DEFAULT_PORT = 3774;

/** The port set for the local service: `service.env` as the service reads it, then this shell. */
async function configuredPort(baseDir: string): Promise<number | undefined> {
  const environment = await readServiceEnvironment(baseDir).catch(() => process.env);
  const port = environment.KITEPORT_PORT?.trim() ?? "";
  return /^\d+$/.test(port) ? Number(port) : undefined;
}

/** Settings the background service runs with: `service.env` entries win over this shell's env. */
export const configuredRuntimeSettings = async (baseDir: string) =>
  readKiteportRuntimeConfig(
    baseDir,
    await readServiceEnvironment(baseDir).catch(() => process.env),
  );

const DISCLAIMER =
  "Unofficial project; not affiliated with T3 Tools, Inc. or Anthropic. Uses Anthropic's undocumented Claude APIs with your own account  -  use at your own risk.";

const fail = (message: string) => new CliError.UserError({ cause: message });

async function promptLine(question: string): Promise<string> {
  const readline = NodeReadlinePromises.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    return (await readline.question(question)).trim();
  } finally {
    readline.close();
  }
}

interface LocalDescriptor {
  readonly environmentId?: string;
  readonly label?: string;
  readonly serverVersion?: string;
  readonly orchestrationProtocolVersion?: number;
}

const loopbackOrigin = (port: number) => `http://127.0.0.1:${port}`;
const descriptorUrl = (origin: string) => `${origin}/.well-known/t3/environment`;

async function fetchDescriptor(origin: string): Promise<LocalDescriptor | undefined> {
  try {
    const response = await fetch(descriptorUrl(origin), {
      signal: AbortSignal.timeout(1_500),
    });
    if (!response.ok) return undefined;
    const body = (await response.json()) as Record<string, unknown>;
    return {
      ...(typeof body.environmentId === "string" ? { environmentId: body.environmentId } : {}),
      ...(typeof body.label === "string" ? { label: body.label } : {}),
      ...(typeof body.serverVersion === "string" ? { serverVersion: body.serverVersion } : {}),
      ...(typeof body.orchestrationProtocolVersion === "number"
        ? { orchestrationProtocolVersion: body.orchestrationProtocolVersion }
        : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * The origin this home's server answers on, within about 25 seconds. Its own record says which: with
 * no port configured it picks a free one when 3774 is taken, another server may answer on the
 * configured port, and with a KITEPORT_HOST it may not listen on localhost.
 */
const waitForServer = Effect.fn("kiteport.cli.wait_for_server")(function* (
  statePath: string,
  configured: number | undefined,
) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const server = Option.getOrUndefined(yield* readLiveServerRuntimeState(statePath));
    if (
      server !== undefined &&
      server.port === (configured ?? server.port) &&
      (yield* Effect.promise(() => fetchDescriptor(server.origin))) !== undefined
    ) {
      return server.origin;
    }
    yield* Effect.sleep("800 millis");
  }
  return undefined;
});

/** Whether `fetch` blocks the port, as browsers do: 6000, for example. Nothing listens on it yet. */
const isBlockedPort = (port: number) =>
  fetch(descriptorUrl(loopbackOrigin(port)), { signal: AbortSignal.timeout(1_500) }).then(
    () => false,
    (error: unknown) =>
      error instanceof Error && error.cause instanceof Error && error.cause.message === "bad port",
  );

/**
 * Whether this home's service must restart to listen on `port`, and the service.env entry that
 * brings it back to where it is now. Fails if the service could not use the port.
 */
const planPort = Effect.fn("kiteport.cli.plan_port")(function* (
  config: ServerConfig.ServerConfig["Service"],
  port: number,
  lan: boolean,
) {
  const { entries } = yield* CliService.readServiceEnv(config.baseDir);
  const running = Option.getOrUndefined(
    yield* readLiveServerRuntimeState(config.serverRuntimeStatePath),
  );
  const saved = entries.KITEPORT_PORT;
  const current = running?.port ?? Number(saved ?? KITEPORT_DEFAULT_PORT);
  // The saved port can be one that the service never restarted on.
  const previous = saved === undefined || running === undefined ? saved : String(running.port);
  const plan = { number: port, previous };
  if (port === current) return { ...plan, moves: false };
  // Checked first, so that a working service is not stopped for nothing. The listener check is for
  // macOS, where a server on all addresses can share a port that another program has on localhost.
  const net = yield* NetService.NetService;
  const host = entries.KITEPORT_HOST ?? (lan ? "0.0.0.0" : "127.0.0.1");
  const problem =
    (yield* net.hasListenerOnHost(port, isWildcardHost(host) ? "127.0.0.1" : host)) ||
    !(yield* net.canListenOnHost(port, host))
      ? "another program has it, or this user may not listen on it"
      : (yield* Effect.promise(() => isBlockedPort(port)))
        ? "browsers block it"
        : undefined;
  if (problem !== undefined) {
    return yield* fail(
      `Kiteport cannot use port ${port}: ${problem}. The service was not changed. Choose another --port.`,
    );
  }
  return { ...plan, moves: true };
});

const configLayerFor = (config: ServerConfig.ServerConfig["Service"]) =>
  Layer.merge(CliService.layer(config), ServerSecretStore.layer).pipe(
    Layer.provideMerge(ServerConfig.layer(config)),
  );

// status

export const kiteportStatusCommand = Command.make("status", {
  ...projectLocationFlags,
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print status as JSON."),
    Flag.withDefault(false),
  ),
  apiStats: Flag.Boolean("api-stats").pipe(
    Flag.withDescription("Include the Claude API request log summary and recent requests."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Show Kiteport status: Claude login, cloud environment, transport, port, service and request stats.",
  ),
  Command.withHandler(
    Effect.fn("kiteport.cli.status")(function* (flags) {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig({ baseDir: flags.baseDir }, logLevel, {
        quietLogs: true,
      });
      const runtime = getCloudRuntime(config.baseDir);
      const cloud = runtime.client.accountStatus();
      const storedEnvironmentId =
        process.env.KITEPORT_ENVIRONMENT_ID?.trim() ||
        runtime.store.getKv("default-environment-id");
      const setup = yield* readSetup().pipe(Effect.provide(configLayerFor(config)));
      const serverPort =
        (yield* Effect.promise(() => configuredPort(config.baseDir))) ?? KITEPORT_DEFAULT_PORT;
      const settings = yield* Effect.promise(() => configuredRuntimeSettings(config.baseDir));
      const descriptor = yield* Effect.promise(() => fetchDescriptor(loopbackOrigin(serverPort)));
      const requestStats = flags.apiStats ? summarizeRequestLog(config.baseDir) : undefined;
      const cloudEnvironment =
        storedEnvironmentId === undefined
          ? undefined
          : yield* Effect.promise(() =>
              runtime.client
                .listEnvironments()
                .then((environments) => environments.find((env) => env.id === storedEnvironmentId))
                .catch(() => undefined),
            );

      const report = {
        product: "kiteport",
        version: packageJson.version,
        t3codeBase: packageJson.t3codeBase,
        disclaimer: DISCLAIMER,
        cloud: {
          authenticated: cloud.authenticated,
          expired: cloud.expired,
          source: cloud.source,
          transport: cloud.transport,
          transportDescription: cloud.transportDescription,
          email: cloud.email ?? null,
          plan: cloud.plan ?? null,
          organizationUuid: cloud.organizationUuid ?? null,
          organizationName: cloud.organizationName ?? null,
          loginExpiresAt: cloud.expiresAt ?? null,
          pollProfile: settings.pollProfile,
          sessionScope: settings.sessionScope,
        },
        cloudEnvironment: {
          id: storedEnvironmentId ?? null,
          name: cloudEnvironment?.name ?? null,
        },
        server: {
          running: descriptor !== undefined,
          port: serverPort,
          host: config.host ?? "127.0.0.1",
          home: config.baseDir,
          label: descriptor?.label ?? null,
          serverVersion: descriptor?.serverVersion ?? null,
          environmentId: descriptor?.environmentId ?? null,
          url: `http://127.0.0.1:${serverPort}`,
        },
        service: {
          installed: setup.service.installed,
          installedVersion: setup.service.installedVersion ?? null,
          otherBaseDir: setup.service.otherBaseDir ?? null,
        },
        connect:
          setup.connect === null ? null : { enabled: setup.connect, revoked: setup.connectRevoked },
        lan: { enabled: setup.lan, hostOverride: setup.host ?? null },
        ...(requestStats !== undefined ? { requestStats } : {}),
      };

      if (flags.json) {
        yield* Console.log(JSON.stringify(report, null, 2));
        return;
      }

      const loginLine = cloud.authenticated
        ? `signed in${cloud.email !== undefined ? ` as ${cloud.email}` : ""}${cloud.plan !== undefined ? ` (Claude ${cloud.plan})` : ""} via ${cloud.source}`
        : cloud.expired
          ? `login expired (${cloud.source})  -  run \`kiteport login\``
          : "not signed in  -  run `kiteport up` or `kiteport login`";
      const serviceLine = setup.service.installed
        ? `installed${setup.service.installedVersion !== undefined ? ` (v${setup.service.installedVersion})` : ""}`
        : "not installed (run `kiteport up` or `kiteport service install`)";
      const lines = [
        `Kiteport v${packageJson.version} (T3 Code ${packageJson.t3codeBase})  -  ${DISCLAIMER}`,
        "",
        `Claude       ${loginLine}`,
        `Transport    ${cloud.transport} (poll profile: ${settings.pollProfile}, scope: ${settings.sessionScope})`,
        `Environment  ${storedEnvironmentId ?? "not selected"}${cloudEnvironment !== undefined ? ` (${cloudEnvironment.name})` : ""}`,
        `Server       ${descriptor !== undefined ? `running on http://127.0.0.1:${serverPort} · label "${descriptor.label ?? "?"}" · v${descriptor.serverVersion ?? "?"}` : `not running on port ${serverPort}`}`,
        `Home         ${config.baseDir}`,
        `Service      ${serviceLine}`,
        `Access       LAN ${setup.lan ? "on" : "off"} · T3 Connect ${setup.connect === true ? "on" : "off"}`,
      ];
      if (requestStats !== undefined) {
        lines.push(
          "",
          `Requests     ${requestStats.entries} logged · ${requestStats.lastMinute} in the last minute`,
          `By label     ${
            Object.entries(requestStats.byLabel)
              .map(([label, count]) => `${label}=${count}`)
              .join(" ") || "none"
          }`,
          "",
          "Recent requests:",
          ...requestStats.recent.map(
            (entry) =>
              `  ${new Date(entry.at).toISOString()} ${entry.method} ${entry.path} → ${entry.status} (${entry.durationMs}ms, ${entry.label}${entry.fromCache ? ", cache" : ""})`,
          ),
        );
      }
      yield* Console.log(lines.join("\n"));
    }),
  ),
);

// login / logout

const loginFlags = {
  ...projectLocationFlags,
  noBrowser: Flag.Boolean("no-browser").pipe(
    Flag.withDescription("Do not open a browser window; print what to do instead."),
    Flag.withDefault(false),
  ),
};

function openBrowserLogin(baseDir: string, noBrowser: boolean) {
  return Effect.promise<BrowserLoginResult>(async () => {
    if (noBrowser) {
      return {
        opened: false,
        loginDetected: false,
        profileDir: NodePath.join(baseDir, "browser"),
      };
    }
    return runBrowserLogin({
      profileDir: NodePath.join(baseDir, "browser"),
      homeDir: baseDir,
      onPrompt: (message) => {
        process.stdout.write(`${message}\n`);
      },
    });
  });
}

export const kiteportLoginCommand = Command.make("login", loginFlags).pipe(
  Command.withDescription(
    "Sign in to Claude. Kiteport reuses the Claude Code CLI login when present, otherwise signs in to claude.ai in a persistent browser profile and authorizes Claude API access.",
  ),
  Command.withHandler(
    Effect.fn("kiteport.cli.login")(function* (flags) {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig({ baseDir: flags.baseDir }, logLevel, {
        quietLogs: true,
      });
      const runtime = getCloudRuntime(config.baseDir);
      const before = runtime.client.accountStatus();
      if (before.authenticated) {
        yield* Console.log(
          `Already signed in${before.email !== undefined ? ` as ${before.email}` : ""}${before.plan !== undefined ? ` (Claude ${before.plan})` : ""} via ${before.source}.`,
        );
        return;
      }
      const result = yield* openBrowserLogin(config.baseDir, flags.noBrowser);
      if (result.error !== undefined) {
        yield* Console.log(result.error);
        return;
      }
      if (!result.opened) {
        yield* Console.log(
          `Open https://claude.ai/code in a browser to sign in, or log in with the Claude Code CLI (\`claude\`).\nBrowser profile: ${result.profileDir}`,
        );
        return;
      }
      const after = runtime.client.accountStatus();
      if (after.authenticated) {
        yield* Console.log(
          `Signed in${after.email !== undefined ? ` as ${after.email}` : ""}${after.plan !== undefined ? ` (Claude ${after.plan})` : ""} via ${after.source}.`,
        );
      } else if (result.loginDetected && result.oauthError !== undefined) {
        yield* Console.log(
          `claude.ai login saved in the browser profile (${result.profileDir}), but Claude API authorization failed: ${result.oauthError}`,
        );
      } else if (result.loginDetected) {
        yield* Console.log(
          `claude.ai login saved in the browser profile (${result.profileDir}), but Claude API authorization was not completed. Run \`kiteport login\` again.`,
        );
      } else {
        yield* Console.log(
          "No login was detected. Run `kiteport login` again and finish signing in, or log in with the Claude Code CLI.",
        );
      }
    }),
  ),
);

export const kiteportLogoutCommand = Command.make("logout", projectLocationFlags).pipe(
  Command.withDescription(
    "Clear Kiteport's stored browser login, browser-derived Claude authorization and cloud environment selection. (The Claude Code CLI login is managed by `claude`.)",
  ),
  Command.withHandler(
    Effect.fn("kiteport.cli.logout")(function* (flags) {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig({ baseDir: flags.baseDir }, logLevel, {
        quietLogs: true,
      });
      const runtime = getCloudRuntime(config.baseDir);
      const profileDir = NodePath.join(config.baseDir, "browser");
      const oauthFile = browserOAuthCredentialsPath(config.baseDir);
      const fs = yield* Effect.promise(() => import("node:fs"));
      fs.rmSync(profileDir, { recursive: true, force: true });
      fs.rmSync(oauthFile, { force: true });
      runtime.store.deleteKv("default-environment-id");
      yield* Console.log(
        `Cleared Kiteport's browser profile (${profileDir}), browser-derived Claude authorization (${oauthFile}) and cloud environment selection.\nThe Claude Code CLI login is managed by \`claude\`; run \`claude auth logout\` to remove it too.`,
      );
    }),
  ),
);

// doctor

export const kiteportDoctorCommand = Command.make("doctor", {
  ...projectLocationFlags,
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print the checks as JSON."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Check Kiteport's Claude login, API reachability, cloud environment, service, local server, port coexistence (3773/3774) and state database.",
  ),
  Command.withHandler(
    Effect.fn("kiteport.cli.doctor")(function* (flags) {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig({ baseDir: flags.baseDir }, logLevel, {
        quietLogs: true,
      });
      const runtime = getCloudRuntime(config.baseDir);
      const cloud = runtime.client.accountStatus();
      const api = yield* Effect.promise(async () => {
        try {
          const environments = await runtime.client.listEnvironments({ fresh: true });
          return { ok: true as const, environments: environments.length };
        } catch (cause) {
          return {
            ok: false as const,
            error: cause instanceof Error ? cause.message : String(cause),
          };
        }
      });
      const setup = yield* readSetup().pipe(Effect.provide(configLayerFor(config)));
      const serverPort =
        (yield* Effect.promise(() => configuredPort(config.baseDir))) ?? KITEPORT_DEFAULT_PORT;
      const descriptor = yield* Effect.promise(() => fetchDescriptor(loopbackOrigin(serverPort)));
      const realT3 = yield* Effect.promise(() => fetchDescriptor(loopbackOrigin(3773)));
      const storedEnvId =
        process.env.KITEPORT_ENVIRONMENT_ID?.trim() ||
        runtime.store.getKv("default-environment-id");
      const checks: Array<{
        readonly name: string;
        readonly ok: boolean;
        readonly detail: string;
      }> = [
        {
          name: "claude login",
          ok: cloud.authenticated,
          detail: cloud.authenticated
            ? `${cloud.email ?? "account"}${cloud.plan !== undefined ? ` (Claude ${cloud.plan})` : ""} via ${cloud.source}, transport ${cloud.transport}`
            : cloud.expired
              ? "login expired  -  run `kiteport login`"
              : "no Claude login found  -  run `kiteport up` or `kiteport login`",
        },
        {
          name: "claude api",
          ok: api.ok,
          detail: api.ok
            ? `reachable · ${api.environments} environment${api.environments === 1 ? "" : "s"}`
            : api.error,
        },
        {
          name: "cloud environment",
          ok: storedEnvId !== undefined && storedEnvId.length > 0,
          detail: storedEnvId ?? "not selected  -  run `kiteport up`",
        },
        {
          name: "service",
          ok: setup.service.installed,
          detail: setup.service.installed
            ? `${setup.service.installedVersion ?? "unknown version"} · LAN ${setup.lan ? "on" : "off"} · T3 Connect ${setup.connect === true ? "on" : "off"}`
            : "not installed  -  run `kiteport up`",
        },
        {
          name: `kiteport server :${serverPort}`,
          ok: descriptor !== undefined,
          detail:
            descriptor !== undefined
              ? `running · label "${descriptor.label ?? "?"}" · v${descriptor.serverVersion ?? "?"}`
              : "not responding (the service may be stopped: `kiteport service restart`)",
        },
        {
          name: "port 3773 (T3 Code)",
          ok: true,
          detail:
            realT3 !== undefined
              ? `a real T3 Code server is running ("${realT3.label ?? "?"}"); Kiteport uses ${config.port} and ${config.baseDir} so both coexist`
              : "no T3 Code server detected; Kiteport runs independently on " + String(config.port),
        },
        {
          name: "state database",
          ok: true,
          detail: `${runtime.store.getKv("default-environment-id") !== undefined ? "initialized" : "empty"} · ${runtime.store.listSessions().length} known session(s)`,
        },
      ];
      const ok = checks.every((check) => check.ok);
      if (flags.json) {
        yield* Console.log(JSON.stringify({ ok, disclaimer: DISCLAIMER, checks }, null, 2));
        return;
      }
      const lines = [
        `Kiteport doctor  -  v${packageJson.version} (T3 Code ${packageJson.t3codeBase})`,
        "",
        ...checks.map((check) => `${check.ok ? "✓" : "✗"} ${check.name}: ${check.detail}`),
        "",
        DISCLAIMER,
      ];
      yield* Console.log(lines.join("\n"));
    }),
  ),
);

// up

function spawnPair(baseDir: string): number {
  const entry = process.argv[1];
  const isScript =
    entry !== undefined &&
    (entry.endsWith(".ts") || entry.endsWith(".mjs") || entry.endsWith(".js"));
  const args = isScript ? [entry!, "pair", "--base-dir", baseDir] : ["pair", "--base-dir", baseDir];
  const result = NodeChildProcess.spawnSync(process.execPath, args, {
    stdio: "inherit",
    env: process.env,
  });
  return result.status ?? 1;
}

export const kiteportUpCommand = Command.make("up", {
  ...projectLocationFlags,
  environment: Flag.String("environment").pipe(
    Flag.withDescription("Claude cloud environment id to use for new threads (skips the picker)."),
    Flag.optional,
  ),
  port: Flag.Int("port").pipe(
    Flag.withSchema(PortSchema),
    Flag.withDescription(
      "Port for the Kiteport environment (default 3774). Restarts an installed service that listens on another one.",
    ),
    Flag.optional,
  ),
  connect: Flag.Boolean("connect").pipe(
    Flag.withDescription(
      "Let your devices connect through T3 Connect with your T3 account, and ask nothing about access. --no-connect unlinks.",
    ),
    Flag.optional,
  ),
  lan: Flag.Boolean("lan").pipe(
    Flag.withDescription(
      "Allow LAN connections with pairing codes, and ask nothing about access. Turn off with --no-lan.",
    ),
    Flag.optional,
  ),
  yes: Flag.Boolean("yes").pipe(
    Flag.withDescription(
      "Ask nothing. A first setup turns LAN on and leaves T3 Connect off; after that, access stays as it is.",
    ),
    Flag.withDefault(false),
  ),
  noBrowser: Flag.Boolean("no-browser").pipe(
    Flag.withDescription("Never open a browser window during setup."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Kiteport setup: sign in to claude.ai, pick a Claude cloud environment, choose how your other devices connect, install the background service, and print the pairing link, app link and QR code. Run it again to change these. Without a terminal it asks nothing, as with --yes.",
  ),
  Command.withShortDescription(
    "Set up Kiteport: Claude login, cloud environment, background service, pairing.",
  ),
  Command.withExamples([
    { command: "npx kiteport up", description: "Interactive first-time setup." },
    { command: "npx kiteport up --yes --lan", description: "Take defaults, allow LAN pairing." },
    {
      command: "npx kiteport up --environment env_123 --no-connect",
      description: "Pick an environment, no T3 Connect.",
    },
  ]),
  Command.withHandler(
    Effect.fn("kiteport.cli.up")(function* (flags) {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig({ baseDir: flags.baseDir }, logLevel, {
        quietLogs: true,
      });
      const baseDir = config.baseDir;
      const runtime = getCloudRuntime(baseDir);

      yield* Console.log(
        `\nKiteport  -  every thread gets its own machine in the cloud.\n${DISCLAIMER}\n`,
      );

      // 1. Claude login
      let cloud = runtime.client.accountStatus();
      if (!cloud.authenticated) {
        yield* Console.log("Step 1/4 · Claude login  -  no Claude login found.");
        if (flags.noBrowser) {
          yield* Console.log(
            "  Open https://claude.ai/code in a browser with `kiteport login` (or run `claude` to log in with the Claude Code CLI), then rerun `kiteport up`.",
          );
        } else {
          const result = yield* openBrowserLogin(baseDir, false);
          if (result.error !== undefined) yield* Console.log(`  ${result.error}`);
          cloud = runtime.client.accountStatus();
          if (!cloud.authenticated) {
            yield* Console.log(
              result.loginDetected && result.oauthError !== undefined
                ? `  claude.ai login saved in the browser profile, but Claude API authorization failed: ${result.oauthError}`
                : result.loginDetected
                  ? "  claude.ai login saved in the browser profile, but Claude API authorization was not completed  -  run `kiteport login` again."
                  : "  Continuing without a detected login  -  run `kiteport login` any time.",
            );
          }
        }
      }
      if (cloud.authenticated) {
        yield* Console.log(
          `Step 1/4 · Claude login  -  signed in${cloud.email !== undefined ? ` as ${cloud.email}` : ""}${cloud.plan !== undefined ? ` (Claude ${cloud.plan})` : ""} via ${cloud.source}.`,
        );
      }

      // 2. Cloud environment picker
      const environmentResult = yield* Effect.promise(async () => {
        try {
          const environments = await runtime.client.listEnvironments({ fresh: true });
          return { ok: true as const, environments };
        } catch (cause) {
          return {
            ok: false as const,
            error: cause instanceof Error ? cause.message : String(cause),
          };
        }
      });
      const savedId = savedEnvironmentId(runtime.store);
      let environmentId: string | undefined;
      let environmentName: string | undefined;
      if (environmentResult.ok) {
        const active = environmentResult.environments.filter(
          (environment) => !environment.archived,
        );
        if (Option.isSome(flags.environment)) {
          const wanted = flags.environment.value;
          const found = environmentResult.environments.find(
            (environment) => environment.id === wanted,
          );
          if (found === undefined) {
            return yield* fail(`Unknown Claude cloud environment: ${wanted}`);
          }
          environmentId = found.id;
          environmentName = found.name;
        } else if (active.length === 0) {
          return yield* fail(
            "No active Claude cloud environment found. Create one at https://claude.ai/code (or check that Claude Code cloud sessions are enabled for your account), then rerun `kiteport up`.",
          );
        } else {
          const savedIndex = active.findIndex((environment) => environment.id === savedId);
          if (savedId !== undefined && savedIndex === -1) {
            yield* Console.log(
              `The saved cloud environment (${savedId}) is no longer active in this Claude account, so the first active one is the default now.`,
            );
          }
          const defaultIndex = Math.max(savedIndex, 0);
          let chosen = active[defaultIndex]!;
          if (active.length > 1 && !flags.yes && interactiveTerminal()) {
            yield* Console.log("Step 2/4 · Choose the Claude cloud environment for new threads:");
            active.forEach((environment, index) => {
              process.stdout.write(`  ${index + 1}. ${environment.name} (${environment.id})\n`);
            });
            const answer = yield* Effect.promise(() =>
              promptLine(`Select 1-${active.length} [${defaultIndex + 1}]: `),
            );
            chosen = active[Number(answer) - 1] ?? chosen;
          }
          environmentId = chosen.id;
          environmentName = chosen.name;
        }
      } else {
        yield* Console.log(
          `Step 2/4 · Cloud environments unavailable (${environmentResult.error}). ${savedId === undefined ? "" : `The saved one (${savedId}) stays selected. `}You can pick one later with \`kiteport up --environment <id>\`.`,
        );
      }
      if (environmentId !== undefined) {
        yield* Console.log(
          `Step 2/4 · Cloud environment  -  ${environmentName} (${environmentId}).`,
        );
      }

      // 3. Port + service install (reuse T3's service installer for launchd/systemd)
      const setup = yield* readSetup().pipe(Effect.provide(configLayerFor(config)));
      const { entries } = yield* CliService.readServiceEnv(baseDir);
      const asks =
        !flags.yes &&
        Option.isNone(flags.connect) &&
        Option.isNone(flags.lan) &&
        interactiveTerminal();
      // T3 Code asks when no flag names a route, and otherwise keeps the ones not named. When it
      // cannot ask and no service is installed, LAN is named here: a first setup turns it on, a later
      // one goes by service.env, and T3 Connect stays off, which T3 Code would turn on there.
      const access = {
        connect: flags.connect,
        lan:
          asks || setup.service.installed
            ? flags.lan
            : Option.orElseSome(flags.lan, () => setup.lan || entries.KITEPORT_LAN === undefined),
      };
      const newPort = Option.getOrUndefined(flags.port);
      const logHint = `Check \`kiteport service status\` and the log in ${baseDir}/userdata/logs/boot-service.log`;
      const fs = yield* FileSystem.FileSystem;
      const checkMove = Effect.fn("kiteport.cli.check_move")(
        function* (outcome: "restarted" | "queued" | "skipped") {
          // A queued restart stops this process too.
          if (outcome === "queued") return;
          if (outcome === "skipped") {
            return yield* fail(
              `The service was not restarted, so it keeps its old port. ${logHint}.`,
            );
          }
          const answering = yield* waitForServer(config.serverRuntimeStatePath, newPort);
          if (answering === undefined) {
            return yield* fail(
              `The server did not answer on port ${newPort}, so the service goes back to its old port. ${logHint}.`,
            );
          }
        },
        Effect.provideService(FileSystem.FileSystem, fs),
      );
      const portServices = yield* Effect.context<
        FileSystem.FileSystem | NetService.NetService | Path.Path
      >();
      const configured = newPort ?? (yield* Effect.promise(() => configuredPort(baseDir)));
      const expectedPort = configured ?? KITEPORT_DEFAULT_PORT;
      if (asks) {
        yield* Console.log("Step 3/4 · Choose how your other devices reach this machine:");
      }
      let cancelled = true;
      yield* runCloudCommand(
        { baseDir: flags.baseDir },
        setUp({
          baseDir: flags.baseDir,
          ...access,
          yes: flags.yes,
          headless: flags.noBrowser,
          // The T3 Code app on this machine pairs over localhost, with no route on.
          localService: true,
          port:
            newPort === undefined
              ? undefined
              : (lan) =>
                  planPort(config, newPort, lan).pipe(
                    Effect.map(({ moves, ...plan }) => ({
                      ...plan,
                      checkMove: moves ? checkMove : undefined,
                    })),
                    Effect.provideContext(portServices),
                  ),
          beforeChange: ({ lan, connect }) =>
            Effect.suspend(() => {
              cancelled = false;
              // A running server uses it for the next thread, so not before the last question. A
              // restart can end this process, so not later either.
              if (environmentId !== undefined) {
                runtime.store.setKv("default-environment-id", environmentId);
              }
              return Console.log(
                `Step 3/4 · Setting up the background service (port ${expectedPort}, LAN ${lan ? "on" : "off"}${setup.connect === null ? "" : `, T3 Connect ${connect ? "on" : "off"}`})...`,
              );
            }),
        }),
        { quietLogs: true },
      );
      if (cancelled) return;

      // 4. Pairing link + QR (wait for the freshly started service to answer first)
      const origin = yield* waitForServer(config.serverRuntimeStatePath, configured);
      yield* Console.log("\nStep 4/4 · Pair with the T3 Code app:\n");
      if (origin === undefined) {
        return yield* fail(
          `The server is not answering on port ${expectedPort} yet. ${logHint}, then run \`npx kiteport pair\`.`,
        );
      }
      const status = yield* Effect.sync(() => spawnPair(baseDir));
      if (status !== 0) {
        return yield* fail(
          "Could not mint a pairing code right now (the service may still be starting). Run `npx kiteport pair` in a few seconds.",
        );
      }
      yield* Console.log(
        `\nOpen the pairing link, or run \`npx kiteport pair\` any time.\nApp link form: ${buildPairingAppLink(`${origin.replace("//127.0.0.1:", "//localhost:")}/`)}\n`,
      );
    }),
  ),
);

// probe

export const kiteportProbeCommand = Command.make("probe", {
  ...projectLocationFlags,
  environment: Flag.String("environment").pipe(
    Flag.withDescription("Claude cloud environment id (defaults to the selected one)."),
    Flag.optional,
  ),
  model: Flag.String("model").pipe(
    Flag.withDescription("Model slug for the probe session (default claude-sonnet-5-5)."),
    Flag.optional,
  ),
  prompt: Flag.String("prompt").pipe(
    Flag.withDescription("Prompt sent to the cloud session."),
    Flag.withDefault("Reply with exactly one word: pong"),
  ),
  keep: Flag.Boolean("keep").pipe(
    Flag.withDescription("Keep the probe session active instead of archiving it."),
    Flag.withDefault(false),
  ),
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print the result as JSON."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Protocol smoke test: create one tiny Claude Code cloud session, stream its transcript to stdout, archive it and print request counts.",
  ),
  Command.withHandler(
    Effect.fn("kiteport.cli.probe")(function* (flags) {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig({ baseDir: flags.baseDir }, logLevel, {
        quietLogs: flags.json,
      });
      const runtime = getCloudRuntime(config.baseDir);
      const result = yield* Effect.tryPromise({
        try: async () => {
          const environmentId = Option.isSome(flags.environment)
            ? flags.environment.value
            : await runtime.resolveEnvironmentId();
          const model = Option.getOrElse(flags.model, () => runtime.config.defaultModel);
          const startedAt = Date.now();
          const session = await runtime.client.createSession({
            environmentId,
            model,
            title: "Kiteport probe",
            tags: ["kiteport", "probe"],
          });
          if (!flags.json) {
            process.stdout.write(
              `created ${session.id}${session.sessionUrl !== undefined ? ` · ${session.sessionUrl}` : ""}\n`,
            );
          }
          await runtime.client.sendUserMessage(session.id, flags.prompt);
          const deadline = Date.now() + 90_000;
          let cursor = 0;
          let settled = false;
          const transcript: Array<{
            readonly seq: string;
            readonly type: string;
            readonly summary: string;
          }> = [];
          while (Date.now() < deadline && !settled) {
            const page = await runtime.client.fetchEvents(session.id, cursor, { limit: 200 });
            for (const event of page.events) {
              const seq = Number(event.sequenceNum);
              if (!Number.isFinite(seq) || seq <= cursor) continue;
              cursor = seq;
              runtime.store.ingestEvents(session.id, [event]);
              const payload = event.payload as Record<string, unknown>;
              const type = typeof payload.type === "string" ? payload.type : "unknown";
              const subtype = typeof payload.subtype === "string" ? `/${payload.subtype}` : "";
              const text = extractProbeText(payload);
              transcript.push({
                seq: String(seq),
                type: type + subtype,
                summary: text.slice(0, 400),
              });
              if (!flags.json) {
                process.stdout.write(
                  `  #${seq} ${type}${subtype}${text.length > 0 ? `  -  ${text.replaceAll("\n", " ").slice(0, 200)}` : ""}\n`,
                );
              }
              if (type === "result") settled = true;
            }
            if (!settled) {
              if (page.events.length === 0) {
                // Poll every second while active: the probe is a single viewed thread.
                await new Promise((resolve) => setTimeout(resolve, 1_000));
              }
            }
          }
          if (!flags.keep) {
            await runtime.client.archiveSession(session.id).catch(() => undefined);
          }
          return {
            sessionId: session.id,
            sessionUrl: session.sessionUrl ?? null,
            environmentId,
            model,
            settled,
            archived: !flags.keep,
            durationMs: Date.now() - startedAt,
            transcript,
            requests: runtime.client.stats(),
          };
        },
        catch: (cause) => fail(cause instanceof Error ? cause.message : String(cause)),
      });
      if (flags.json) {
        yield* Console.log(JSON.stringify(result, null, 2));
      } else {
        yield* Console.log(
          `\n${result.settled ? "✓ turn settled" : "✗ no result event within 90s"} · ${result.durationMs}ms · ${result.requests.total} requests (${
            Object.entries(result.requests.byLabel)
              .map(([label, count]) => `${label}=${count}`)
              .join(", ") || "none"
          })${result.archived ? " · session archived" : ""}`,
        );
      }
    }),
  ),
);

function extractProbeText(payload: Record<string, unknown>): string {
  const message = payload.message as Record<string, unknown> | undefined;
  if (message === undefined || message === null) {
    if (typeof payload.result === "string") return payload.result;
    return "";
  }
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: Array<string> = [];
  for (const block of content) {
    if (block !== null && typeof block === "object") {
      const value = block as Record<string, unknown>;
      if (value.type === "text" && typeof value.text === "string") parts.push(value.text);
      if (value.type === "tool_use" && typeof value.name === "string")
        parts.push(`[tool_use ${value.name}]`);
      if (value.type === "tool_result" && typeof value.content === "string")
        parts.push(`[tool_result ${value.content.slice(0, 120)}]`);
    }
  }
  if (parts.length > 0) return parts.join(" ");
  if (typeof payload.result === "string") return payload.result;
  return "";
}

// import

const CloudSessionImportResult = Schema.Struct({
  threadId: Schema.String,
  projectId: Schema.String,
  cloudSessionId: Schema.String,
  title: Schema.String,
  created: Schema.Boolean,
  transcriptEntries: Schema.Number,
});

export const kiteportImportCommand = Command.make("import", {
  ...projectLocationFlags,
  sessionId: Argument.String("session").pipe(
    Argument.withDescription("Claude Code cloud session id (session_… or cse_…)."),
    Argument.optional,
  ),
  project: Flag.String("project").pipe(
    Flag.withDescription("Project id or a path inside the project. Defaults to this directory."),
    Flag.withDefault("."),
  ),
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print the result as JSON."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Import an existing Claude Code cloud session as a T3 thread in a project, with its transcript. The next turn continues the same cloud session.",
  ),
  Command.withExamples([
    {
      command: "kiteport import session_abc123 --project .",
      description: "Import a cloud session into the current project.",
    },
    {
      command: "kiteport import",
      description: "Pick a recent active cloud session interactively.",
    },
  ]),
  Command.withHandler(
    Effect.fn("kiteport.cli.import")(function* (flags) {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig({ baseDir: flags.baseDir }, logLevel, {
        quietLogs: flags.json,
      });
      const runtime = getCloudRuntime(config.baseDir);
      let sessionId = Option.getOrUndefined(flags.sessionId)?.trim() || undefined;
      if (sessionId === undefined) {
        const listed = yield* Effect.tryPromise({
          try: async () => {
            const page = await runtime.client.listSessions({
              statuses: "active",
              limit: 20,
              fresh: true,
            });
            return page.sessions.filter((session) => session.environmentKind === "anthropic_cloud");
          },
          catch: (cause) =>
            fail(
              `Could not list Claude cloud sessions: ${cause instanceof Error ? cause.message : String(cause)}`,
            ),
        });
        if (listed.length === 0) {
          return yield* fail("No active Claude Code cloud sessions found.");
        }
        if (flags.json || !process.stdin.isTTY) {
          const choices = listed
            .map(
              (session, index) =>
                `  ${index + 1}. ${session.id}${session.title !== undefined ? `  -  ${session.title}` : ""}`,
            )
            .join("\n");
          return yield* fail(
            `Pass a cloud session id (session_… or cse_…). Active cloud sessions:\n${choices}`,
          );
        }
        yield* Console.log("Active Claude Code cloud sessions:");
        listed.forEach((session, index) => {
          process.stdout.write(
            `  ${index + 1}. ${session.id}${session.title !== undefined ? `  -  ${session.title}` : ""}\n`,
          );
        });
        const answer = yield* Effect.promise(() => promptLine(`Select 1-${listed.length} [1]: `));
        const index = answer.length === 0 ? 0 : Number(answer) - 1;
        const chosen =
          listed[Number.isInteger(index) && index >= 0 && index < listed.length ? index : 0]!;
        sessionId = chosen.id;
      }
      const chosenSessionId = sessionId;
      yield* withThreadTools(
        { baseDir: flags.baseDir, json: flags.json, clientLabel: "kiteport import" },
        Effect.fn("kiteport.cli.import.session")(function* (tools) {
          const project = yield* resolveProject(tools, flags.project);
          const result = yield* tools.call(
            "t3_cloud_session_import",
            { projectId: project.id, cloudSessionId: chosenSessionId },
            CloudSessionImportResult,
          );
          if (flags.json) {
            yield* printJson(result);
          } else {
            yield* Console.log(
              `${result.created ? "Imported" : "Already imported"} ${result.cloudSessionId} as thread ${result.threadId} in project "${project.title}" (${result.transcriptEntries} transcript entries).`,
            );
          }
        }),
      ).pipe(reportThreadErrors);
    }),
  ),
);

// cleanup

export const kiteportCleanupCommand = Command.make("cleanup", {
  ...projectLocationFlags,
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withDescription("List the sessions that would be archived without archiving them."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Archive Claude Code cloud sessions created by Kiteport on this machine (probe and test sessions).",
  ),
  Command.withHandler(
    Effect.fn("kiteport.cli.cleanup")(function* (flags) {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig({ baseDir: flags.baseDir }, logLevel, {
        quietLogs: true,
      });
      const runtime = getCloudRuntime(config.baseDir);
      const stored = runtime.store.listSessions().filter((session) => !session.archived);
      if (stored.length === 0) {
        yield* Console.log("No Kiteport-created cloud sessions to archive.");
        return;
      }
      const archived: Array<string> = [];
      for (const session of stored) {
        if (flags.dryRun) {
          yield* Console.log(
            `would archive ${session.sessionId}${session.title !== undefined ? `  -  ${session.title}` : ""}`,
          );
        } else {
          const result = yield* Effect.promise(() =>
            runtime.client
              .archiveSession(session.sessionId)
              .then(() => true)
              .catch((cause: unknown) => {
                process.stderr.write(
                  `could not archive ${session.sessionId}: ${cause instanceof Error ? cause.message : String(cause)}\n`,
                );
                return false;
              }),
          );
          if (result) archived.push(session.sessionId);
        }
      }
      if (!flags.dryRun) {
        yield* Console.log(`Archived ${archived.length} of ${stored.length} session(s).`);
      }
    }),
  ),
);
