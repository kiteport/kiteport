import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import packageJson from "../../package.json" with { type: "json" };
import { runningLauncherVersion } from "../cloud/servicePreflight.ts";

/**
 * An update from the app asks which launcher runs the service, and refuses when it cannot tell.
 * Upstream finds it by its executable name and version line, which are Kiteport's own here, and has
 * no test for either.
 */
it.layer(NodeServices.layer)("the launcher of a running Kiteport service", (it) => {
  const LAUNCHER_PID = "4242";

  /** macOS: this process is a server that `program` started as the service launcher. */
  const versionOf = (program: string, inode: string) =>
    runningLauncherVersion.pipe(
      Effect.provideService(HostProcess.Platform, "darwin"),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) =>
          Effect.sync(() => {
            if (command._tag !== "StandardCommand") throw new Error("Expected a standard command");
            const { command: name, args } = command;
            const line = args.join(" ");
            let output = "";
            if (name === "/usr/sbin/lsof")
              output = `p${LAUNCHER_PID}\nftxt\ni${inode}\nn${program}\n`;
            else if (name === program) {
              output = `kiteport v1.4.2 (T3 Code ${packageJson.t3codeBase})\nUnofficial; not affiliated.\n`;
            } else if (line.includes("ppid=")) output = `${LAUNCHER_PID}\n`;
            else if (line.endsWith(LAUNCHER_PID)) output = `${program} __service-launcher\n`;
            else output = `${program} serve\n`;
            const bytes = Stream.make(new TextEncoder().encode(output));
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: bytes,
              stderr: Stream.empty,
              all: bytes,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            });
          }),
        ),
      ),
    );

  it.effect("is known from the runtime it was started from", () =>
    Effect.gen(function* () {
      const program = "/Users/me/.kiteport/runtime/versions/1.1.2/kiteport";
      assert.equal(yield* versionOf(program, "1"), "1.1.2");
    }),
  );

  it.effect("is known from what its own copy of the launcher prints", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "kiteport-launcher-" });
      const program = path.join(home, "runtime/launcher/kiteport");
      yield* fs.makeDirectory(path.dirname(program), { recursive: true });
      yield* fs.writeFileString(program, "");
      const inode = Option.getOrThrow((yield* fs.stat(program)).ino);
      assert.equal(yield* versionOf(program, String(inode)), "1.4.2");
    }),
  );

  it.effect("is not taken from a T3 Code runtime", () =>
    Effect.gen(function* () {
      assert.isNull(yield* versionOf("/Users/me/.t3/runtime/versions/0.1.18/t3", "1"));
    }),
  );
});
