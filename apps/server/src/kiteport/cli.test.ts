// oxlint-disable effecttsgo/node-builtin-import -- test writes a temporary service.env
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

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
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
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

it.layer(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, FetchHttpClient.layer),
)("kiteport up --no-lan on a new machine", (it) => {
  const runUp = Effect.fn("test.kiteport_up")(function* (options: {
    readonly answers: boolean;
    readonly pairs?: boolean;
    readonly serviceEnv?: string;
    readonly shellPort?: string;
    readonly args?: ReadonlyArray<string>;
    /** The port the started server listens on, as its record in the home says. */
    readonly serverPort?: number;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "kiteport-up-test-" });

    // No request reaches Claude: the command reuses this home's runtime.
    const { client } = yield* Effect.acquireRelease(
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
    vi.spyOn(client, "listEnvironments").mockResolvedValue([
      {
        id: "env_test",
        name: "Test",
        description: "",
        archived: false,
        configType: undefined,
        networking: undefined,
        raw: {},
      },
    ]);

    let installs = 0;
    const requests: Array<string> = [];
    const unit = { unitPath: `${baseDir}/kiteport.plist`, logPath: `${baseDir}/service.log` };
    const bootService = BootService.BootService.of({
      status: Effect.sync(() => ({
        ...unit,
        supported: true,
        installed: installs > 0,
        current: installs > 0,
      })),
      withStopped: (operation) => operation,
      restart: Effect.die("a new service is not restarted"),
      install: () =>
        Effect.gen(function* () {
          installs++;
          yield* fs.makeDirectory(`${baseDir}/userdata`, { recursive: true });
          yield* persistServerRuntimeState({
            path: `${baseDir}/userdata/server-runtime.json`,
            state: yield* makePersistedServerRuntimeState({
              config: { host: undefined, privateNetworkOnly: false, devUrl: undefined },
              port: options.serverPort ?? 45999,
            }),
          });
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
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        vi.stubGlobal("fetch", async (url: string) => {
          requests.push(url);
          if (!options.answers || installs === 0) throw new Error("connection refused");
          return Response.json({ label: "Kiteport" });
        });
        vi.stubEnv("KITEPORT_PORT", options.shellPort);
        const argv = process.argv;
        process.argv = [argv[0]!, entry];
        return argv;
      }),
      (argv) =>
        Effect.sync(() => {
          process.argv = argv;
          vi.unstubAllGlobals();
          vi.unstubAllEnvs();
        }),
    );

    // The wait for the server runs on the test clock, which advances until the command ends.
    const passTime = TestClock.adjust("1 second").pipe(
      Effect.andThen(TestClock.withLive(Effect.sleep("1 millis"))),
      Effect.forever,
    );
    const exit = yield* Command.runWith(kiteportUpCommand, { version: packageJson.version })([
      "--base-dir",
      baseDir,
      "--no-lan",
      ...(options.args ?? ["--port", "45999"]),
    ]).pipe(
      Effect.raceFirst(passTime),
      Effect.provideService(BootService.BootService, bootService),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provide(
        Layer.mergeAll(
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
          Layer.fresh(TestConsole.layer),
        ),
      ),
      Effect.exit,
    );
    return {
      exit,
      installs,
      requests: new Set(requests),
      serviceEnv: yield* fs.readFileString(`${baseDir}/service.env`),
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
});
