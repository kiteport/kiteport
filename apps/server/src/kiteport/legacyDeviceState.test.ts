// oxlint-disable effecttsgo/node-builtin-import -- runs the remote device script against real processes in a temp home
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { DEVICE_HUB_VERSION } from "../device/DeviceToolchain.ts";
import { remoteDeviceScript } from "../device/sshDeviceScript.ts";

const HUB = `import * as http from "node:http";
const args = process.argv.slice(2);
http.createServer((_request, response) => response.end("ok")).listen(Number(args[args.indexOf("--port") + 1]), "127.0.0.1", () => {
  console.log("  Local:   http://localhost/?token=printed-token");
});`;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// regression: #98 Kiteport and T3 Code installed and pruned tools in one folder on the SSH host.
it.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "keeps its own folder on the SSH host and stops only its own hub in T3 Code's",
  () => {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kiteport-ssh-device-"));
    const pids: Array<number> = [];
    const write = (file: string, contents: string, mode = 0o644) => {
      NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
      NodeFS.writeFileSync(file, contents, { mode });
      return file;
    };
    const installHub = (tools: string, version: string) => {
      const install = NodePath.join(tools, `expo-device-hub@${version}`);
      write(NodePath.join(install, ".install-complete"), version);
      return write(NodePath.join(install, "node_modules/expo-device-hub/dist/server/cli.mjs"), HUB);
    };
    const run = (mode: "start" | "stop") =>
      NodeChildProcess.spawnSync(process.execPath, [], {
        input: remoteDeviceScript("kiteport-owner", mode),
        env: {
          HOME: home,
          PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin`,
          ANDROID_HOME: NodePath.join(home, "sdk"),
        },
        encoding: "utf8",
      });
    try {
      for (const tool of [
        "platform-tools/adb",
        "emulator/emulator",
        "cmdline-tools/latest/bin/avdmanager",
      ]) {
        write(NodePath.join(home, "sdk", tool), "#!/bin/sh\nexit 0\n", 0o755);
      }
      const shared = NodePath.join(home, ".t3/device");
      // Three releases: Kiteport's pruning would have dropped the oldest from a shared folder.
      const entry = installHub(NodePath.join(shared, "tools"), "0.0.1");
      installHub(NodePath.join(shared, "tools"), "0.0.2");
      installHub(NodePath.join(shared, "tools"), "0.0.3");
      installHub(NodePath.join(home, ".kiteport/device/tools"), DEVICE_HUB_VERSION);
      const startOldHub = (owner: string, port: number) => {
        const state = NodePath.join(shared, "hosts", owner);
        // Through a shell that exits, so that nothing here has to reap the hub once it is stopped.
        const { stdout } = NodeChildProcess.spawnSync(
          "/bin/sh",
          [
            "-c",
            '"$0" "$1" --port "$2" >/dev/null 2>&1 & echo $!',
            process.execPath,
            entry,
            `${port}`,
          ],
          { encoding: "utf8" },
        );
        const pid = Number(stdout.trim());
        pids.push(pid);
        write(
          NodePath.join(state, "hub.json"),
          JSON.stringify({ owner, pid, port, entryPath: entry }),
        );
        return { pid, state };
      };
      const mine = startOldHub("kiteport-owner", 48_211);
      const theirs = startOldHub("t3code-owner", 48_212);
      const sharedTools = NodeFS.readdirSync(NodePath.join(shared, "tools"));

      const started = run("start");
      expect(started.stderr).toBe("");
      pids.push(
        JSON.parse(
          NodeFS.readFileSync(
            NodePath.join(home, ".kiteport/device/hosts/kiteport-owner/hub.json"),
            "utf8",
          ),
        ).pid,
      );
      expect(alive(mine.pid)).toBe(false);
      expect(NodeFS.existsSync(mine.state)).toBe(false);
      expect(alive(theirs.pid)).toBe(true);
      expect(NodeFS.existsSync(NodePath.join(theirs.state, "hub.json"))).toBe(true);
      expect(NodeFS.readdirSync(NodePath.join(shared, "tools"))).toEqual(sharedTools);
      expect(run("stop").status).toBe(0);
      expect(alive(theirs.pid)).toBe(true);
    } finally {
      for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL");
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  },
);
