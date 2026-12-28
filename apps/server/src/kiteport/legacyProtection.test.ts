// oxlint-disable effecttsgo/node-builtin-import -- runs the protection scripts with a stub systemctl in a temp dir
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServiceProtection from "../cloud/serviceProtection.ts";
import * as ProcessRunner from "../processRunner.ts";
import { formatKeptProtection, readLegacyProtection } from "./legacyProtection.ts";

const NEW = "90-kiteport-protect.conf";
const OLD = "90-t3code-protect.conf";

/** A machine whose sudo runs the real script on `root` and whose systemctl does nothing. */
const makeMachine = Effect.gen(function* () {
  const root = yield* Effect.acquireRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kiteport-protection-"))),
    (directory) => Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
  );
  const bin = NodePath.join(root, "bin");
  NodeFS.mkdirSync(bin);
  NodeFS.writeFileSync(NodePath.join(bin, "systemctl"), "#!/bin/sh\n", { mode: 0o755 });
  const control = { sudoFails: false, sudoCalls: 0, atPasswordPrompt: () => {} };
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      if (command._tag !== "StandardCommand" || command.command !== "sudo") {
        throw new Error("Unexpected command");
      }
      control.sudoCalls += 1;
      control.atPasswordPrompt();
      const [shell = "", ...args] = command.args.map(String);
      const status = control.sudoFails
        ? 1
        : NodeChildProcess.spawnSync(shell, args, {
            env: { PATH: `${bin}:/usr/bin:/bin` },
          }).status;
      const code = ChildProcessSpawner.ExitCode(status ?? 1);
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        stdout: Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        exitCode: Effect.succeed(code),
        exitStatus: Effect.succeed({ _tag: "Exited", code }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );
  const systemUnitDir = NodePath.join(root, "system");
  const planFor = (uid: number, remoteAccessUnits = ServiceProtection.REMOTE_ACCESS_UNITS) =>
    ServiceProtection.protectionPlan({
      uid,
      userUnitDir: NodePath.join(root, String(uid), "systemd", "user"),
      remoteAccessUnits,
      systemUnitDir,
    });
  const dropInsOf = (plan: ServiceProtection.ProtectionPlan) => [
    ...plan.system,
    plan.managerDefaults,
    ...plan.user,
  ];
  const oldPath = (file: string) => file.replace(NEW, OLD);
  const t3CodePath = (file: string) =>
    oldPath(file).replace("kiteport.service.d", "t3code.service.d");
  const write = (paths: ReadonlyArray<readonly [string, string]>) => {
    for (const [file, contents] of paths) {
      NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
      NodeFS.writeFileSync(file, contents);
    }
  };
  const run = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      ChildProcessSpawner.ChildProcessSpawner | ProcessRunner.ProcessRunner | FileSystem.FileSystem
    >,
  ) =>
    effect.pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(
        ProcessRunner.ProcessRunner,
        ProcessRunner.ProcessRunner.of({
          run: () =>
            Effect.succeed({
              stdout: "",
              stderr: "",
              code: ChildProcessSpawner.ExitCode(0),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            }),
        }),
      ),
    );
  return {
    control,
    planFor,
    /** As T3 Code's own `protect` leaves the machine. */
    protectT3Code: (uid: number) =>
      write(dropInsOf(planFor(uid)).map(({ path, contents }) => [t3CodePath(path), contents])),
    /** As `kiteport service protect` of 1.1.2 leaves it. */
    protectOldKiteport: (uid: number) =>
      write(dropInsOf(planFor(uid)).map(({ path, contents }) => [oldPath(path), contents])),
    protect: (uid: number, remoteAccessUnits?: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const legacy = yield* readLegacyProtection(planFor(uid));
        const plan = { ...planFor(uid, remoteAccessUnits?.slice()), legacy };
        yield* run(ServiceProtection.applyProtection(plan));
        return legacy;
      }),
    undo: (uid: number) =>
      Effect.gen(function* () {
        const legacy = yield* readLegacyProtection(planFor(uid));
        const installed = yield* ServiceProtection.installedProtection({ ...planFor(uid), legacy });
        if (installed !== undefined) yield* run(ServiceProtection.removeProtection(installed));
        return { legacy, installed };
      }),
    /** Every drop-in on the machine, relative to it. */
    files: (name: string) => NodeFS.globSync(`**/${name}`, { cwd: root }).map(String).sort(),
    t3CodeFiles: (uid: number) =>
      dropInsOf(planFor(uid))
        .map(({ path }) => NodePath.relative(root, t3CodePath(path)))
        .sort(),
    kiteportFiles: (uid: number) =>
      dropInsOf(planFor(uid))
        .map(({ path }) => NodePath.relative(root, path))
        .sort(),
  };
});

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "protection beside T3 Code",
  () => {
    // regression: #98 Kiteport's undo removed T3 Code's protection.
    it.effect("protects and undoes without touching T3 Code's drop-ins", () =>
      Effect.gen(function* () {
        const machine = yield* makeMachine;
        machine.protectT3Code(1000);

        // Nothing of Kiteport's is there yet.
        expect((yield* machine.undo(1000)).installed).toBeUndefined();
        expect(machine.control.sudoCalls).toBe(0);

        yield* machine.protect(1000);
        expect(machine.files(NEW)).toEqual(machine.kiteportFiles(1000));
        expect(machine.files(OLD)).toEqual(machine.t3CodeFiles(1000));

        const { legacy } = yield* machine.undo(1000);
        expect(machine.files(NEW)).toEqual([]);
        expect(machine.files(OLD)).toEqual(machine.t3CodeFiles(1000));
        expect(formatKeptProtection(legacy)).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("moves the drop-ins of Kiteport 1.1.2 to its own names", () =>
      Effect.gen(function* () {
        const machine = yield* makeMachine;
        machine.protectOldKiteport(1000);
        yield* machine.protect(1000);
        expect(machine.files(NEW)).toEqual(machine.kiteportFiles(1000));
        expect(machine.files(OLD)).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("undoes the protection of Kiteport 1.1.2", () =>
      Effect.gen(function* () {
        const machine = yield* makeMachine;
        machine.protectOldKiteport(1000);
        yield* machine.undo(1000);
        expect([...machine.files(NEW), ...machine.files(OLD)]).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("leaves shared drop-ins to T3 Code when both protected themselves", () =>
      Effect.gen(function* () {
        const machine = yield* makeMachine;
        machine.protectOldKiteport(1000);
        machine.protectT3Code(1000);
        const { legacy } = yield* machine.undo(1000);
        expect(machine.files(OLD)).toEqual(machine.t3CodeFiles(1000));
        expect(formatKeptProtection(legacy)[0]).toContain("T3 Code protects itself");
        // Only Kiteport's own file went, which needs no root.
        expect(machine.control.sudoCalls).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("keeps another user's T3 Code protection", () =>
      Effect.gen(function* () {
        const machine = yield* makeMachine;
        machine.protectOldKiteport(1000);
        machine.protectT3Code(1001);
        yield* machine.undo(1000);
        expect(machine.files(OLD)).toEqual(machine.t3CodeFiles(1001));

        // A user without Kiteport protection is told nothing about the other user's.
        const { legacy, installed } = yield* machine.undo(1002);
        expect(installed).toBeUndefined();
        expect(formatKeptProtection(legacy)).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("leaves drop-ins that nothing proves to be Kiteport's, and says so", () =>
      Effect.gen(function* () {
        const machine = yield* makeMachine;
        machine.protectOldKiteport(1000);
        const proof = machine.files(OLD).filter((file) => file.includes("kiteport.service.d"));
        expect(proof).toHaveLength(1);
        const before = machine.files(OLD).filter((file) => !proof.includes(file));
        const root = machine.planFor(1000).systemUnitDir;
        NodeFS.rmSync(NodePath.join(NodePath.dirname(root), proof[0]!));

        const { legacy, installed } = yield* machine.undo(1000);
        expect(installed).toBeUndefined();
        expect(machine.files(OLD)).toEqual(before);
        const message = formatKeptProtection(legacy).join("\n");
        expect(message).toContain("nothing shows");
        for (const file of before) expect(message).toContain(file);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("leaves everything when it cannot read whether T3 Code is protected", () =>
      Effect.gen(function* () {
        const machine = yield* makeMachine;
        machine.protectOldKiteport(1000);
        const before = machine.files(OLD);
        const t3CodeUnit = NodePath.join(
          NodePath.dirname(NodePath.dirname(machine.planFor(1000).user[0]!.path)),
          "t3code.service.d",
        );
        // A link to itself: neither there nor absent.
        NodeFS.symlinkSync(t3CodeUnit, t3CodeUnit);

        const { legacy, installed } = yield* machine.undo(1000);
        expect(installed).toBeUndefined();
        expect(machine.files(OLD)).toEqual(before);
        expect(formatKeptProtection(legacy)[0]).toContain("nothing shows");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect.each(["protect", "undo"] as const)(
      "keeps what T3 Code writes while %s waits for the password",
      (mode) =>
        Effect.gen(function* () {
          const machine = yield* makeMachine;
          machine.protectOldKiteport(1000);
          machine.control.atPasswordPrompt = () => machine.protectT3Code(1000);
          if (mode === "undo") yield* machine.undo(1000);
          else yield* machine.protect(1000);
          expect(machine.files(OLD)).toEqual(machine.t3CodeFiles(1000));
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect.each(["protect", "undo"] as const)("can repeat a %s that sudo refused", (mode) =>
      Effect.gen(function* () {
        const machine = yield* makeMachine;
        machine.protectOldKiteport(1000);
        const before = machine.files(OLD);
        const attempt: Effect.Effect<
          unknown,
          ServiceProtection.ServiceProtectionError,
          FileSystem.FileSystem
        > = mode === "undo" ? machine.undo(1000) : machine.protect(1000);
        machine.control.sudoFails = true;
        expect((yield* Effect.exit(attempt))._tag).toBe("Failure");
        expect(machine.files(OLD)).toEqual(before);
        expect(machine.files(NEW)).toEqual([]);

        machine.control.sudoFails = false;
        yield* attempt;
        expect(machine.files(OLD)).toEqual([]);
        expect(machine.files(NEW)).toEqual(mode === "undo" ? [] : machine.kiteportFiles(1000));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  },
);
