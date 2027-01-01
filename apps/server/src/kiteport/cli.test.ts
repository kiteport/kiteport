// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- test writes a temporary service.env and stubs the fetch the command uses
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Cause from "effect/Cause";
import * as Command from "effect/cli/Command";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Terminal from "effect/Terminal";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
  readLiveServerRuntimeState,
} from "../serverRuntimeState.ts";
import { readServiceEnv } from "../cli/service.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as CliState from "../cloud/CliState.ts";
import { resolveCliAuthConfig } from "../cli/config.ts";
import * as ServerConfig from "../config.ts";
import { UpConnectHooks } from "../cli/up.ts";
import { configuredRuntimeSettings, kiteportUpCommand } from "./cli.ts";
import { getCloudRuntime } from "./CloudRuntime.ts";

describe("kiteport status settings", () => {
  let home: string;
  beforeEach(() => {
    home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kiteport-status-"));
    vi.stubEnv("KITEPORT_SESSION_SCOPE", undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    NodeFS.rmSync(home, { recursive: true, force: true });
  });

  it("reports the scope from the environment, with service.env winning as in the service", async () => {
    expect((await configuredRuntimeSettings(home)).sessionScope).toBe("shared");
    vi.stubEnv("KITEPORT_SESSION_SCOPE", "owned");
    expect((await configuredRuntimeSettings(home)).sessionScope).toBe("owned");
    vi.stubEnv("KITEPORT_SESSION_SCOPE", "shared");
    NodeFS.writeFileSync(
      NodePath.join(home, "service.env"),
      "KITEPORT_SESSION_SCOPE=owned\nKITEPORT_POLL_PROFILE=fast\n",
    );
    expect(await configuredRuntimeSettings(home)).toMatchObject({
      sessionScope: "owned",
      pollProfile: "fast",
    });
  });
});

/** Answers each question with the next keys. "quit" is Ctrl+C, and a question without keys fails. */
const makeTerminal = (questions: ReadonlyArray<ReadonlyArray<string>>) => {
  const left = [...questions];
  return Terminal.make({
    columns: Effect.succeed(80),
    rows: Effect.succeed(24),
    size: Queue.unbounded<Terminal.Size, Cause.Done>(),
    readInput: Effect.gen(function* () {
      const keys = left.shift();
      if (keys === undefined) return yield* Effect.die("asked a question too many");
      const input = yield* Queue.unbounded<Terminal.UserInput, Cause.Done>();
      for (const name of keys) {
        if (name === "quit") yield* Queue.end(input);
        else {
          yield* Queue.offer(input, {
            input: Option.some(name),
            key: { name, ctrl: false, meta: false, shift: false },
          });
        }
      }
      return input;
    }),
    readLine: Effect.die("no line is read"),
    display: () => Effect.void,
  });
};

it.layer(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, FetchHttpClient.layer),
)("kiteport up", (it) => {
  const runUp = Effect.fn("test.kiteport_up")(function* (options: {
    readonly answers: boolean;
    readonly pairs?: boolean;
    readonly serviceEnv?: string;
    readonly shellPort?: string;
    readonly args?: ReadonlyArray<string>;
    /** The LAN flag, or null for none. */
    readonly lanFlag?: "--lan" | "--no-lan" | null;
    /** The port a started server listens on, if not the one in service.env. */
    readonly serverPort?: number;
    /** A service is installed already, and its server listens on this port. */
    readonly installedOn?: number;
    /**
     * What goes wrong with the installed service. "restart" stops it and fails once, "skipped"
     * leaves it alone, and "install" fails to replace an outdated one.
     */
    readonly fails?: "restart" | "skipped" | "install";
    /** The one address the server listens on, instead of localhost. */
    readonly host?: string;
    /** The server does not come up on this port. */
    readonly deadPort?: number;
    /** A port that another program listens on. */
    readonly takenPort?: number;
    /** Runs in a terminal. The keys for each question it asks, in turn. */
    readonly questions?: ReadonlyArray<ReadonlyArray<string>>;
    /** Only stdin is a terminal. */
    readonly redirected?: boolean;
    /** The active cloud environments, or null if the list fails to load. Default: env_test. */
    readonly environments?: ReadonlyArray<string> | null;
    readonly archivedEnvironment?: string;
    /** The cloud environment picked before. */
    readonly savedEnvironment?: string | undefined;
    /** The line typed in step 2. */
    readonly environmentAnswer?: string;
    /** T3 Connect is on, and the running server does not turn it off. */
    readonly stuckConnect?: boolean;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "kiteport-up-test-" });

    // No request reaches Claude: the command reuses this home's runtime.
    const { client, store } = yield* Effect.acquireRelease(
      Effect.sync(() => getCloudRuntime(baseDir)),
      (runtime) =>
        Effect.sync(() => {
          vi.restoreAllMocks();
          runtime.close();
        }),
    );
    vi.spyOn(client, "accountStatus").mockReturnValue({
      ...client.accountStatus(),
      authenticated: true,
    });
    const { environments = ["env_test"], archivedEnvironment, savedEnvironment } = options;
    vi.spyOn(client, "listEnvironments").mockImplementation(async () => {
      if (environments === null) throw new Error("offline");
      return [...(archivedEnvironment ? [archivedEnvironment] : []), ...environments].map((id) => ({
        id,
        name: `Name of ${id}`,
        description: "",
        archived: id === archivedEnvironment,
        configType: undefined,
        networking: undefined,
        raw: {},
      }));
    });
    if (savedEnvironment !== undefined) {
      store.setKv("default-environment-id", savedEnvironment);
    }
    if (options.stuckConnect) {
      const config = yield* resolveCliAuthConfig({ baseDir: Option.some(baseDir) }, Option.none());
      yield* CliState.setCliDesiredCloudLink(true, "managed").pipe(
        Effect.provide(ServerSecretStore.layer.pipe(Layer.provide(ServerConfig.layer(config)))),
      );
    }

    let installs = 0;
    /** The port in service.env at each restart. */
    const restarts: Array<string | undefined> = [];
    const requests: Array<string> = [];
    /** The addresses checked for a free port. */
    const checkedHosts: Array<string> = [];
    let connectLinks = 0;
    /** What step 2 shows, up to the answer. */
    let asked = "";
    const configuredPort = Effect.map(
      readServiceEnv(baseDir),
      ({ entries }) => entries.KITEPORT_PORT,
    );
    const statePath = `${baseDir}/userdata/server-runtime.json`;
    const recordServer = Effect.fn("test.record_server")(function* (port: number) {
      const host = (yield* readServiceEnv(baseDir)).entries.KITEPORT_HOST;
      yield* fs.makeDirectory(`${baseDir}/userdata`, { recursive: true });
      yield* persistServerRuntimeState({
        path: statePath,
        state: yield* makePersistedServerRuntimeState({
          config: { host, privateNetworkOnly: false, devUrl: undefined },
          port,
        }),
      });
    });
    const startServer = Effect.gen(function* () {
      const port = options.serverPort ?? Number((yield* configuredPort) ?? 3774);
      if (port === options.deadPort) return yield* fs.remove(statePath);
      yield* recordServer(port);
    });
    const installed = () => options.installedOn !== undefined || installs > 0;
    const unit = { unitPath: `${baseDir}/kiteport.plist`, logPath: `${baseDir}/service.log` };
    const bootService = BootService.BootService.of({
      status: Effect.sync(() => ({
        ...unit,
        supported: true,
        installed: installed(),
        current: installed() && options.fails !== "install",
      })),
      withStopped: (operation) => operation,
      restart: Effect.gen(function* () {
        restarts.push(yield* configuredPort);
        if (options.fails === "skipped") return "skipped" as const;
        if (options.fails === "restart" && restarts.length === 1) {
          yield* fs.remove(statePath);
          return yield* new BootService.BootServiceCommandError({ step: "starting the service" });
        }
        yield* startServer;
        return "restarted" as const;
      }).pipe(
        Effect.provideContext(services),
        Effect.catchTags({ PlatformError: Effect.die, ServerRuntimeStateError: Effect.die }),
      ),
      install: () =>
        options.fails === "install"
          ? Effect.fail(
              new BootService.BootServicePrerequisiteError({ problem: "linger-disabled" }),
            )
          : Effect.gen(function* () {
              installs++;
              yield* startServer;
              return { ...unit, program: ["kiteport"], baseDir };
            }).pipe(Effect.provideContext(services), Effect.orDie),
      uninstall: Effect.succeed(false),
    });

    // `up` runs its own entry file again as `pair`; this one records the arguments.
    const entry = `${baseDir}/entry.mjs`;
    const pairedWith = `${baseDir}/paired-with.json`;
    yield* fs.writeFileString(
      entry,
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(pairedWith)}, JSON.stringify(process.argv.slice(2))); process.exit(${options.pairs === false ? 1 : 0});`,
    );
    if (options.serviceEnv !== undefined) {
      yield* fs.writeFileString(`${baseDir}/service.env`, options.serviceEnv);
    }
    if (options.installedOn !== undefined) yield* recordServer(options.installedOn);
    const realFetch = globalThis.fetch;
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        vi.stubGlobal("fetch", async (url: string) => {
          requests.push(url);
          // Refused without a connection.
          if (new URL(url).port === "6000") return realFetch(url);
          const reachable = new URL(url).hostname === (options.host ?? "127.0.0.1");
          if (!options.answers || !installed() || !reachable) throw new Error("connection refused");
          return Response.json({ label: "Kiteport · a VM per thread" });
        });
        vi.stubEnv("KITEPORT_PORT", options.shellPort);
        const argv = process.argv;
        process.argv = [argv[0]!, entry];
        const stdin = Object.getOwnPropertyDescriptor(process, "stdin")!;
        if (options.environmentAnswer !== undefined) {
          const typed = new NodeStream.PassThrough();
          typed.write(`${options.environmentAnswer}\n`);
          Object.defineProperty(process, "stdin", { ...stdin, get: () => typed });
          vi.spyOn(process.stdout, "write").mockImplementation((text) => {
            asked += String(text);
            return true;
          });
        }
        const terminals = [process.stdin, process.stdout].map((stream) => {
          const isTTY = stream.isTTY;
          stream.isTTY =
            options.questions !== undefined ||
            (options.redirected === true && stream === process.stdin);
          return () => (stream.isTTY = isTTY);
        });
        return () => {
          process.argv = argv;
          for (const restore of terminals) restore();
          Object.defineProperty(process, "stdin", stdin);
        };
      }),
      (restore) =>
        Effect.sync(() => {
          restore();
          vi.unstubAllGlobals();
          vi.unstubAllEnvs();
        }),
    );

    // The wait for the server runs on the test clock, which advances until the command ends.
    const passTime = TestClock.adjust("1 second").pipe(
      Effect.andThen(TestClock.withLive(Effect.sleep("1 millis"))),
      Effect.forever,
    );
    const { exit, output } = yield* Command.runWith(kiteportUpCommand, {
      version: packageJson.version,
    })([
      "--base-dir",
      baseDir,
      ...(options.lanFlag === null ? [] : [options.lanFlag ?? "--no-lan"]),
      ...(options.args ?? ["--port", "45999"]),
    ]).pipe(
      Effect.raceFirst(passTime),
      Effect.provideService(BootService.BootService, bootService),
      Effect.provideService(NetService.NetService, {
        ...NetService.make(),
        canListenOnHost: (port, host) =>
          Effect.sync(() => {
            checkedHosts.push(host);
            return port !== options.takenPort;
          }),
        hasListenerOnHost: (port) => Effect.succeed(port === options.takenPort),
      }),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provideService(Terminal.Terminal, makeTerminal(options.questions ?? [])),
      Effect.provideService(UpConnectHooks, {
        hasCloudPublicConfig: true,
        linkEnvironmentForConnect: () =>
          Effect.sync(() => {
            connectLinks++;
            return null;
          }),
        disconnectCloud: () =>
          options.stuckConnect
            ? CliState.setCliDesiredCloudLink(false).pipe(
                Effect.as({ status: "failed", cause: Cause.die("offline") } as const),
              )
            : Effect.die("no T3 Connect link to turn off"),
      }),
      Effect.exit,
      Effect.zipWith(TestConsole.logLines, (exit, lines) => ({ exit, output: lines.join("\n") })),
      Effect.provide(
        Layer.mergeAll(
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
          Layer.fresh(TestConsole.layer),
        ),
      ),
    );
    return {
      exit,
      output,
      asked,
      checkedHosts,
      connectLinks,
      installs,
      restarts,
      /** The port the server listens on in the end. */
      listensOn: Option.getOrUndefined(yield* readLiveServerRuntimeState(statePath))?.port,
      requests: new Set(requests),
      serviceEnv: (yield* fs.exists(`${baseDir}/service.env`))
        ? yield* fs.readFileString(`${baseDir}/service.env`)
        : undefined,
      cloudEnvironment: store.getKv("default-environment-id"),
      paired: (yield* fs.exists(pairedWith))
        ? JSON.parse(yield* fs.readFileString(pairedWith))
        : undefined,
      baseDir,
    };
  });

  it.effect("installs the service for this machine only and pairs with it", () =>
    Effect.gen(function* () {
      const result = yield* runUp({ answers: true });
      expect(result.exit).toEqual(Exit.void);
      expect(result.installs).toBe(1);
      expect(result.serviceEnv).toBe("KITEPORT_PORT=45999\nKITEPORT_LAN=false\n");
      expect(result.requests).toEqual(
        new Set(["http://127.0.0.1:45999/.well-known/t3/environment"]),
      );
      expect(result.paired).toEqual(["pair", "--base-dir", result.baseDir]);
    }),
  );

  it.effect("waits on the port the service reads from service.env", () =>
    Effect.gen(function* () {
      const result = yield* runUp({
        answers: true,
        serviceEnv: "KITEPORT_PORT=45998 # local\n",
        shellPort: "45997",
        serverPort: 45998,
        args: [],
      });
      expect(result.exit).toEqual(Exit.void);
      expect(result.requests).toEqual(
        new Set(["http://127.0.0.1:45998/.well-known/t3/environment"]),
      );
    }),
  );

  it.effect("finds the port a server picked because the default one was taken", () =>
    Effect.gen(function* () {
      const result = yield* runUp({ answers: true, args: [], serverPort: 45996 });
      expect(result.exit).toEqual(Exit.void);
      expect(result.requests).toEqual(
        new Set(["http://127.0.0.1:45996/.well-known/t3/environment"]),
      );
    }),
  );

  it.effect("does not take another server on the configured port for this one", () =>
    Effect.gen(function* () {
      const result = yield* runUp({ answers: true, serverPort: 45996 });
      expect(result.paired).toBeUndefined();
      expect(Exit.isFailure(result.exit) && Cause.pretty(result.exit.cause)).toContain(
        "The server is not answering on port 45999 yet.",
      );
    }),
  );

  it.effect("fails when the server gives no pairing code", () =>
    Effect.gen(function* () {
      const result = yield* runUp({ answers: true, pairs: false });
      expect(result.paired).toEqual(["pair", "--base-dir", result.baseDir]);
      expect(Exit.isFailure(result.exit) && Cause.pretty(result.exit.cause)).toContain(
        "Could not mint a pairing code right now",
      );
    }),
  );

  it.effect("fails when the server does not answer in the end", () =>
    Effect.gen(function* () {
      const result = yield* runUp({ answers: false });
      expect(result.installs).toBe(1);
      expect(result.paired).toBeUndefined();
      expect(Exit.isFailure(result.exit) && Cause.pretty(result.exit.cause)).toContain(
        "The server is not answering on port 45999 yet.",
      );
    }),
  );

  it.effect.each([
    {
      label: "moves to the new port",
      serviceEnv: "KITEPORT_PORT=45994\nKITEPORT_LAN=false\n",
      installedOn: 45994,
      port: 45995,
      restarts: ["45995"],
    },
    {
      label: "moves away from the default port",
      serviceEnv: "KITEPORT_LAN=false\n",
      installedOn: 3774,
      port: 45995,
      restarts: ["45995"],
    },
    {
      label: "moves when service.env has the new port but the server never restarted on it",
      serviceEnv: "KITEPORT_PORT=45995\nKITEPORT_LAN=false\n",
      installedOn: 45994,
      port: 45995,
      restarts: ["45995"],
    },
    {
      label: "moves when it listens on one LAN address only",
      serviceEnv: "KITEPORT_PORT=45994\nKITEPORT_HOST=192.168.1.5\nKITEPORT_LAN=false\n",
      host: "192.168.1.5",
      installedOn: 45994,
      port: 45995,
      restarts: ["45995"],
    },
    {
      label: "keeps running on the same port",
      serviceEnv: "KITEPORT_PORT=45994\nKITEPORT_LAN=false\n",
      installedOn: 45994,
      port: 45994,
      restarts: [],
    },
    {
      label: "keeps running on the default port when that one is named",
      serviceEnv: "KITEPORT_LAN=false\n",
      installedOn: 3774,
      port: 3774,
      restarts: [],
    },
  ])("an installed service $label", ({ label: _, port, restarts, ...input }) =>
    Effect.gen(function* () {
      const result = yield* runUp({
        ...input,
        answers: true,
        args: ["--port", String(port)],
      });
      expect(result.exit).toEqual(Exit.void);
      expect(result.installs).toBe(0);
      expect(result.restarts).toEqual(restarts);
      expect(result.serviceEnv).toContain(`KITEPORT_PORT=${port}\n`);
      expect(result.listensOn).toBe(port);
      expect(result.paired).toEqual(["pair", "--base-dir", result.baseDir]);
    }),
  );

  it.effect.each([
    {
      label: "turns LAN on in a first setup",
      lanFlag: null,
      lan: true,
    },
    {
      label: "turns LAN on in a first setup with other settings in service.env",
      serviceEnv: "KITEPORT_MODEL=claude-opus-5-6\n",
      lanFlag: null,
      lan: true,
    },
    {
      label: "keeps LAN off, and T3 Connect too, when the service was removed",
      serviceEnv: "KITEPORT_LAN=false\n",
      lanFlag: null,
      lan: false,
    },
    {
      label: "keeps LAN on when the service was removed",
      serviceEnv: "KITEPORT_LAN=true\n",
      lanFlag: null,
      lan: true,
    },
    {
      label: "keeps LAN off for an installed service",
      serviceEnv: "KITEPORT_LAN=false\n",
      installedOn: 3774,
      lanFlag: null,
      lan: false,
      restarts: 0,
    },
    {
      label: "keeps LAN on for an installed service",
      serviceEnv: "KITEPORT_LAN=true\n",
      installedOn: 3774,
      lanFlag: null,
      lan: true,
      restarts: 0,
    },
    {
      label: "keeps LAN on for an installed service that has no setting",
      installedOn: 3774,
      lanFlag: null,
      lan: true,
      restarts: 0,
    },
    {
      label: "keeps LAN off when only the port changes",
      serviceEnv: "KITEPORT_PORT=45994\nKITEPORT_LAN=false\n",
      installedOn: 45994,
      args: ["--port", "45995"],
      lanFlag: null,
      lan: false,
      restarts: 1,
      checkedHosts: ["127.0.0.1"],
    },
    {
      label: "keeps LAN on when only the port changes",
      serviceEnv: "KITEPORT_PORT=45994\nKITEPORT_LAN=true\n",
      installedOn: 45994,
      args: ["--port", "45995"],
      lanFlag: null,
      lan: true,
      restarts: 1,
      checkedHosts: ["0.0.0.0"],
    },
    {
      label: "turns LAN on for an installed service with --lan",
      serviceEnv: "KITEPORT_LAN=false\n",
      installedOn: 3774,
      lanFlag: "--lan" as const,
      lan: true,
      restarts: 1,
    },
    {
      label: "turns LAN off for an installed service with --no-lan",
      serviceEnv: "KITEPORT_LAN=true\n",
      installedOn: 3774,
      lanFlag: "--no-lan" as const,
      lan: false,
      restarts: 1,
    },
  ])("$label", ({ label: _, lan, restarts = 0, checkedHosts = [], args = [], ...input }) =>
    Effect.gen(function* () {
      const result = yield* runUp({ ...input, answers: true, args });
      expect(result.exit).toEqual(Exit.void);
      expect(result.installs).toBe(input.installedOn === undefined ? 1 : 0);
      expect(result.restarts).toHaveLength(restarts);
      expect(result.serviceEnv).toContain(`KITEPORT_LAN=${lan}\n`);
      expect(result.checkedHosts).toEqual(checkedHosts);
      expect(result.connectLinks).toBe(0);
      expect(result.output).toContain(`, LAN ${lan ? "on" : "off"}, T3 Connect off)...`);
      expect(result.cloudEnvironment).toBe("env_test");
      expect(result.output).toMatch(lan ? /Local network +on · / : /Local network +off\n/u);
    }),
  );

  // The picker lists "Select all" and "Invert selection" above T3 Connect and Local network.
  const toggleConnect = ["down", "down", "space"];
  const toggleLan = ["down", "down", "down", "space"];

  it.effect.each([
    {
      label: "sets up LAN alone when T3 Connect is unticked and LAN ticked",
      questions: [[...toggleConnect, "down", "space", "return"]],
      args: ["--port", "45995"],
      lan: true,
      installs: 1,
      checkedHosts: ["0.0.0.0"],
    },
    {
      label: "installs the service for this machine when nothing is ticked",
      questions: [[...toggleConnect, "return"]],
      args: ["--port", "45995"],
      lan: false,
      installs: 1,
      checkedHosts: ["127.0.0.1"],
    },
    {
      label: "keeps an installed service as it is when nothing is changed",
      serviceEnv: "KITEPORT_LAN=true\n",
      installedOn: 3774,
      questions: [["return"]],
      lan: true,
    },
    {
      label: "restarts an installed service on a change",
      serviceEnv: "KITEPORT_LAN=false\n",
      installedOn: 3774,
      questions: [[...toggleLan, "return"], ["return"]],
      lan: true,
      restarts: 1,
    },
    {
      label: "asks about the restart only when --lan is given",
      serviceEnv: "KITEPORT_LAN=false\n",
      installedOn: 3774,
      lanFlag: "--lan" as const,
      questions: [["return"]],
      lan: true,
      restarts: 1,
    },
    {
      label: "asks nothing in a first setup with --yes",
      args: ["--yes"],
      questions: [],
      lan: true,
      installs: 1,
    },
    {
      label: "asks nothing in a first setup with --no-connect",
      args: ["--no-connect"],
      questions: [],
      lan: true,
      installs: 1,
    },
    {
      label: "asks nothing about a restart with --yes",
      serviceEnv: "KITEPORT_LAN=false\n",
      installedOn: 3774,
      lanFlag: "--lan" as const,
      args: ["--yes"],
      questions: [],
      lan: true,
      restarts: 1,
    },
  ])(
    "in a terminal, $label",
    ({ label: _, lan, installs = 0, restarts = 0, checkedHosts = [], args = [], ...input }) =>
      Effect.gen(function* () {
        const result = yield* runUp({ lanFlag: null, ...input, answers: true, args });
        expect(result.exit).toEqual(Exit.void);
        expect(result.installs).toBe(installs);
        expect(result.restarts).toHaveLength(restarts);
        expect(result.connectLinks).toBe(0);
        expect(result.checkedHosts).toEqual(checkedHosts);
        expect(result.serviceEnv).toContain(`KITEPORT_LAN=${lan}\n`);
        expect(result.output).toContain(`, LAN ${lan ? "on" : "off"}, T3 Connect off)...`);
        expect(result.cloudEnvironment).toBe("env_test");
        expect(result.paired).toEqual(["pair", "--base-dir", result.baseDir]);
      }),
  );

  it.effect.each([
    {
      label: "the picker is cancelled in a first setup",
      questions: [["quit"]],
      connectLinks: 0,
    },
    {
      label: "T3 Connect, ticked in a first setup, gets no sign-in",
      questions: [["return"]],
      connectLinks: 1,
    },
    {
      label: "the picker is cancelled with a service installed",
      serviceEnv: "KITEPORT_PORT=45994\nKITEPORT_LAN=true\n",
      installedOn: 45994,
      args: ["--port", "45995"],
      questions: [["quit"]],
      connectLinks: 0,
    },
    {
      label: "the restart is declined",
      serviceEnv: "KITEPORT_LAN=false\n",
      installedOn: 3774,
      questions: [[...toggleLan, "return"], ["n"]],
      connectLinks: 0,
    },
    {
      label: "the restart for a new port is declined",
      serviceEnv: "KITEPORT_PORT=45994\nKITEPORT_LAN=true\n",
      installedOn: 45994,
      args: ["--port", "45995"],
      questions: [["return"], ["n"]],
      connectLinks: 0,
    },
  ])("changes nothing when $label", ({ label: _, connectLinks, args = [], ...input }) =>
    Effect.gen(function* () {
      const result = yield* runUp({ ...input, answers: true, lanFlag: null, args });
      expect(result.exit).toEqual(Exit.void);
      expect(result.installs).toBe(0);
      expect(result.restarts).toEqual([]);
      expect(result.connectLinks).toBe(connectLinks);
      expect(result.serviceEnv).toBe(input.serviceEnv);
      expect(result.cloudEnvironment).toBeUndefined();
      expect(result.paired).toBeUndefined();
      expect(result.output).not.toContain("Setting up the background service");
      expect(result.output).not.toContain("Step 4/4");
    }),
  );

  it.effect("says that T3 Connect stays on when the restart to turn it off is declined", () =>
    Effect.gen(function* () {
      const result = yield* runUp({
        answers: true,
        stuckConnect: true,
        serviceEnv: "KITEPORT_LAN=false\n",
        installedOn: 3774,
        lanFlag: null,
        args: [],
        questions: [[...toggleConnect, "return"], ["n"]],
      });
      expect(result.exit).toEqual(Exit.void);
      expect(result.restarts).toEqual([]);
      expect(result.output).toContain("T3 Connect stays on until the service restarts.");
      expect(result.output).not.toContain("Remote access is off");
      expect(result.paired).toEqual(["pair", "--base-dir", result.baseDir]);
    }),
  );

  it.effect("fails when an installed service cannot be updated", () =>
    Effect.gen(function* () {
      const result = yield* runUp({
        answers: true,
        fails: "install",
        serviceEnv: "KITEPORT_LAN=false\n",
        installedOn: 3774,
        lanFlag: null,
        args: [],
        questions: [[...toggleLan, "return"], ["return"]],
      });
      expect(Exit.isFailure(result.exit) && Cause.pretty(result.exit.cause)).toContain(
        "Service setup failed",
      );
      expect(result.serviceEnv).toBe("KITEPORT_LAN=false\n");
      expect(result.paired).toBeUndefined();
    }),
  );

  it.effect("asks nothing when its output is redirected", () =>
    Effect.gen(function* () {
      const result = yield* runUp({
        answers: true,
        redirected: true,
        environments: ["env_test", "env_other"],
        lanFlag: null,
        args: [],
      });
      expect(result.exit).toEqual(Exit.void);
      expect(result.cloudEnvironment).toBe("env_test");
      expect(result.serviceEnv).toBe("KITEPORT_LAN=true\n");
    }),
  );

  const threeEnvironments = ["env_1", "env_2", "env_3"];
  const gone = "is no longer active in this Claude account";

  it.effect.each([
    { label: "keeps the saved one with --yes", args: ["--yes"], picks: "env_3" },
    {
      label: "keeps the saved one with --yes in a terminal",
      args: ["--yes"],
      questions: [],
      picks: "env_3",
    },
    { label: "keeps the saved one without a terminal", picks: "env_3" },
    { label: "takes the one in --environment", args: ["--environment", "env_2"], picks: "env_2" },
    {
      label: "takes the first one when none is saved",
      savedEnvironment: undefined,
      picks: "env_1",
    },
    {
      label: "takes the first one when the saved one was deleted",
      savedEnvironment: "env_deleted",
      picks: "env_1",
      says: `(env_deleted) ${gone}`,
    },
    {
      label: "takes the first active one when the saved one was archived",
      savedEnvironment: "env_archived",
      archivedEnvironment: "env_archived",
      picks: "env_1",
      says: `(env_archived) ${gone}`,
    },
    {
      label: "takes the only one when the saved one was deleted",
      environments: ["env_1"],
      savedEnvironment: "env_deleted",
      picks: "env_1",
      says: `(env_deleted) ${gone}`,
    },
    {
      label: "keeps the saved one when the list fails to load",
      environments: null,
      picks: "env_3",
      says: "The saved one (env_3) stays selected.",
    },
    {
      label: "has the saved one as the default answer",
      environmentAnswer: "",
      picks: "env_3",
      asks: "Select 1-3 [3]: ",
    },
    { label: "takes the default for a wrong answer", environmentAnswer: "4", picks: "env_3" },
    { label: "takes the one that is typed", environmentAnswer: "2", picks: "env_2" },
    {
      label: "has the first one as the default answer when the saved one was deleted",
      savedEnvironment: "env_deleted",
      environmentAnswer: "",
      picks: "env_1",
      says: `(env_deleted) ${gone}`,
      asks: "Select 1-3 [1]: ",
    },
  ])("cloud environment: $label", ({ label: _, picks, says, asks = "", ...input }) =>
    Effect.gen(function* () {
      const result = yield* runUp({
        environments: threeEnvironments,
        savedEnvironment: "env_3",
        args: [],
        ...(input.environmentAnswer === undefined ? {} : { questions: [] }),
        ...input,
        answers: true,
      });
      expect(result.exit).toEqual(Exit.void);
      expect(result.cloudEnvironment).toBe(picks);
      expect(result.asked).toContain(asks);
      if (says === undefined) expect(result.output).not.toContain(gone);
      else expect(result.output).toContain(says);
      if (input.environments !== null) {
        expect(result.output).toContain(`Cloud environment  -  Name of ${picks} (${picks}).`);
      }
    }),
  );

  it.effect("keeps the saved cloud environment when the command is cancelled", () =>
    Effect.gen(function* () {
      const result = yield* runUp({
        answers: true,
        environments: threeEnvironments,
        savedEnvironment: "env_3",
        environmentAnswer: "2",
        lanFlag: null,
        args: [],
        questions: [["quit"]],
      });
      expect(result.output).toContain("Name of env_2");
      expect(result.cloudEnvironment).toBe("env_3");
    }),
  );

  // In a second restart, the service goes back to the old port.
  it.effect.each([
    {
      label: "the restart fails",
      fails: "restart" as const,
      restarts: ["45995", "45994"],
      message: "starting the service",
    },
    {
      label: "the server does not come up",
      deadPort: 45995,
      restarts: ["45995", "45994"],
      message: "The server did not answer on port 45995",
    },
    {
      label: "the server does not come up and service.env had the new one already",
      serviceEnv: "# mine\nKITEPORT_PORT=45995\nKITEPORT_LAN=false\n",
      deadPort: 45995,
      restarts: ["45995", "45994"],
      message: "The server did not answer on port 45995",
      envAfter: "# mine\nKITEPORT_PORT=45994\nKITEPORT_LAN=false\n",
    },
    {
      label: "the restart is skipped",
      fails: "skipped" as const,
      restarts: ["45995", "45994"],
      message: "The service was not restarted",
    },
    {
      label: "the service cannot be updated",
      fails: "install" as const,
      restarts: [],
      message: "Service setup failed",
    },
    {
      label: "another program has the new one",
      takenPort: 45995,
      restarts: [],
      message: "Kiteport cannot use port 45995",
    },
    {
      label: "browsers block the new one",
      port: 6000,
      restarts: [],
      message: "Kiteport cannot use port 6000",
    },
    {
      label: "the restart fails and the old one was the default",
      serviceEnv: "# mine\nKITEPORT_LAN=false\n",
      installedOn: 3774,
      fails: "restart" as const,
      restarts: ["45995", undefined],
      message: "starting the service",
    },
  ])(
    "an installed service keeps its port when $label",
    ({
      restarts,
      message,
      port = 45995,
      installedOn = 45994,
      serviceEnv = "# mine\nKITEPORT_PORT=45994\nKITEPORT_LAN=false\n",
      envAfter = serviceEnv,
      ...input
    }) =>
      Effect.gen(function* () {
        const result = yield* runUp({
          ...input,
          answers: true,
          serviceEnv,
          installedOn,
          args: ["--port", String(port)],
        });
        expect(Exit.isFailure(result.exit) && Cause.pretty(result.exit.cause)).toContain(message);
        expect(result.restarts).toEqual(restarts);
        expect(result.serviceEnv).toBe(envAfter);
        expect(result.listensOn).toBe(installedOn);
        expect(result.paired).toBeUndefined();
      }),
  );
});
