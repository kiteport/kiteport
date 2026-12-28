// oxlint-disable effecttsgo/node-builtin-import -- runs the remote device script against real processes in a temp home
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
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

const makeHost = () => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kiteport-ssh-device-"));
  const shared = NodePath.join(home, ".t3/device");
  const newHubFile = NodePath.join(home, ".kiteport/device/hosts/kiteport-owner/hub.json");
  const pids: Array<number> = [];
  const write = (file: string, contents: string, mode = 0o644) => {
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, contents, { mode });
    return file;
  };
  const installHub = (tools: string, version: string, source: string) => {
    const install = NodePath.join(tools, `expo-device-hub@${version}`);
    write(NodePath.join(install, ".install-complete"), version);
    return write(
      NodePath.join(install, "node_modules/expo-device-hub/dist/server/cli.mjs"),
      source,
    );
  };
  for (const tool of [
    "platform-tools/adb",
    "emulator/emulator",
    "cmdline-tools/latest/bin/avdmanager",
  ]) {
    write(NodePath.join(home, "sdk", tool), "#!/bin/sh\nexit 0\n", 0o755);
  }
  // Three releases: Kiteport's pruning would have dropped the oldest from a shared folder.
  const [entry = ""] = ["0.0.1", "0.0.2", "0.0.3"].map((version) =>
    installHub(NodePath.join(shared, "tools"), version, "setInterval(() => {}, 1_000);"),
  );
  installHub(NodePath.join(home, ".kiteport/device/tools"), DEVICE_HUB_VERSION, HUB);
  return {
    shared,
    write: (file: string, contents: string, mode?: number) =>
      write(NodePath.join(home, file), contents, mode),
    remove: (file: string) => NodeFS.rmSync(NodePath.join(home, file)),
    run: (mode: "start" | "stop") => {
      const result = NodeChildProcess.spawnSync(process.execPath, [], {
        input: remoteDeviceScript("kiteport-owner", mode),
        env: {
          HOME: home,
          PATH: `${NodePath.join(home, "bin")}:/usr/bin:/bin`,
          ANDROID_HOME: NodePath.join(home, "sdk"),
        },
        encoding: "utf8",
      });
      if (mode === "start" && NodeFS.existsSync(newHubFile)) {
        pids.push(JSON.parse(NodeFS.readFileSync(newHubFile, "utf8")).pid);
      }
      return result;
    },
    /** A hub as Kiteport 1.1.2, or T3 Code, left it running. */
    startOldHub: (folder: string, owner = folder) => {
      const state = NodePath.join(shared, "hosts", folder);
      // Through a shell that exits, so that nothing here has to reap the hub once it is stopped.
      const { stdout } = NodeChildProcess.spawnSync(
        "/bin/sh",
        ["-c", '"$0" "$1" --port 4821 >/dev/null 2>&1 & echo $!', process.execPath, entry],
        { encoding: "utf8" },
      );
      const pid = Number(stdout.trim());
      pids.push(pid);
      const hubFile = write(
        NodePath.join(state, "hub.json"),
        JSON.stringify({ owner, pid, port: 4821, entryPath: entry }),
      );
      return { pid, state, hubFile };
    },
    cleanUp: () => {
      for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL");
      NodeFS.rmSync(home, { recursive: true, force: true });
    },
  };
};

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("the SSH device folder", () => {
  // regression: #98 Kiteport and T3 Code installed and pruned tools in one folder on the SSH host.
  it("is Kiteport's own, and only its own hub in T3 Code's folder is stopped", () => {
    const host = makeHost();
    try {
      const mine = host.startOldHub("kiteport-owner");
      const theirs = host.startOldHub("t3code-owner");
      const sharedTools = NodeFS.readdirSync(NodePath.join(host.shared, "tools"));

      expect(host.run("start").stderr).toBe("");
      expect(alive(mine.pid)).toBe(false);
      expect(NodeFS.existsSync(mine.state)).toBe(false);
      expect(host.run("stop").status).toBe(0);
      expect(alive(theirs.pid)).toBe(true);
      expect(NodeFS.existsSync(theirs.hubFile)).toBe(true);
      expect(NodeFS.readdirSync(NodePath.join(host.shared, "tools"))).toEqual(sharedTools);
    } finally {
      host.cleanUp();
    }
  });

  it("keeps the record of an old hub while it may still run", () => {
    const host = makeHost();
    try {
      const mine = host.startOldHub("kiteport-owner");
      host.write("bin/ps", "#!/bin/sh\nexit 1\n", 0o755);
      const unsure = host.run("start");
      expect(unsure.status).toBe(0);
      expect(unsure.stderr).toContain("Kept Kiteport's old device folder");
      expect(alive(mine.pid)).toBe(true);
      expect(NodeFS.existsSync(mine.hubFile)).toBe(true);

      // The next use of the host tries again.
      host.remove("bin/ps");
      expect(host.run("stop").status).toBe(0);
      expect(alive(mine.pid)).toBe(false);
      expect(NodeFS.existsSync(mine.state)).toBe(false);
    } finally {
      host.cleanUp();
    }
  });

  it("keeps the folder when a record is unreadable or an old script still uses it", () => {
    const host = makeHost();
    try {
      const mine = host.startOldHub("kiteport-owner");
      const record = NodeFS.readFileSync(mine.hubFile, "utf8");
      NodeFS.writeFileSync(mine.hubFile, record.slice(0, -5));
      expect(host.run("start").stderr).toContain("Kept Kiteport's old device folder");
      expect(NodeFS.existsSync(mine.hubFile)).toBe(true);

      NodeFS.writeFileSync(mine.hubFile, record);
      const lock = NodePath.join(mine.state, "runtime.lock");
      NodeFS.symlinkSync(`${process.pid}:token`, lock);
      expect(host.run("stop").stderr).toContain("still uses it");
      expect(alive(mine.pid)).toBe(true);

      // A lock whose process is gone does not count.
      NodeFS.rmSync(lock);
      NodeFS.symlinkSync("999999999:token", lock);
      expect(host.run("stop").stderr).toBe("");
      expect(NodeFS.existsSync(mine.state)).toBe(false);
    } finally {
      host.cleanUp();
    }
  });

  it("does not stop a hub that another environment recorded", () => {
    const host = makeHost();
    try {
      const other = host.startOldHub("kiteport-owner", "someone-else");
      expect(host.run("start").status).toBe(0);
      expect(alive(other.pid)).toBe(true);
      expect(NodeFS.existsSync(other.hubFile)).toBe(true);
    } finally {
      host.cleanUp();
    }
  });
});
