import { describe, expect, it } from "@effect/vitest";

import { renderBootServiceTask } from "../cloud/bootService.ts";
import { serviceTaskName, serviceUnitFromEnvironment } from "../serviceLauncher.ts";
import {
  isKiteportServiceTask,
  legacyServiceTaskName,
  registeredServiceTaskName,
} from "./legacyServiceTask.ts";

const kiteportTask = renderBootServiceTask(
  {
    program: [
      "C:\\Users\\R&D\\.kiteport\\runtime\\versions\\1.1.2\\kiteport.exe",
      "__service-launcher",
    ],
    baseDir: "C:\\Users\\R&D\\.kiteport",
    logPath: "C:\\Users\\R&D\\.kiteport\\service.log",
    unitPath: "",
  },
  { userId: "PC\\R&D", homeDir: "C:\\Users\\R&D", conhostPath: "conhost.exe" },
);
// Even a T3 Code home inside a Kiteport folder does not make its task Kiteport's.
const t3CodeTask = kiteportTask
  .replaceAll("kiteport.exe", "t3.exe")
  .replaceAll("kiteport-task.xml", "t3code-task.xml");

const names = {
  current: serviceTaskName("PC", "theo"),
  legacy: legacyServiceTaskName("PC", "theo"),
};

describe("the Windows task name", () => {
  // regression: #98
  it("is not the one T3 Code uses", () => {
    expect(names).toEqual({ current: "kiteport-PC-theo", legacy: "t3code-PC-theo" });
  });

  it("tells Kiteport's task from T3 Code's by the program it starts", () => {
    expect(isKiteportServiceTask(kiteportTask)).toBe(true);
    // Task Scheduler prints its own serialization of the task.
    expect(
      isKiteportServiceTask(
        kiteportTask.replace(/(?<=<Arguments>).*(?=<)/, (value) => value.replaceAll('"', "&quot;")),
      ),
    ).toBe(true);
    expect(t3CodeTask).toContain("t3.exe");
    expect(isKiteportServiceTask(t3CodeTask)).toBe(false);
    expect(isKiteportServiceTask("")).toBe(false);
  });

  it.each([
    { registered: { "kiteport-PC-theo": kiteportTask }, name: names.current },
    { registered: { "t3code-PC-theo": kiteportTask }, name: names.legacy },
    { registered: { "t3code-PC-theo": t3CodeTask }, name: names.current },
    {
      registered: { "kiteport-PC-theo": kiteportTask, "t3code-PC-theo": kiteportTask },
      name: names.current,
    },
    { registered: {}, name: names.current },
  ])("is $name while $registered is registered", async ({ registered, name }) => {
    const tasks: Record<string, string> = registered;
    const calls: Array<string> = [];
    const schtasks = async (...args: ReadonlyArray<string>) => {
      calls.push(args[0] ?? "");
      const stdout = tasks[args[2] ?? ""];
      if (stdout === undefined) throw new Error("The system cannot find the file specified.");
      return { stdout };
    };
    expect(await registeredServiceTaskName(names, schtasks)).toBe(name);
    expect(new Set(calls)).toEqual(new Set(["/Query"]));
  });

  // regression: #98 The launcher looked under %LOCALAPPDATA%\t3code and never moved the task.
  it("lets the launcher find the task file where the installer writes it", async () => {
    const unit = await serviceUnitFromEnvironment({
      T3_BOOT_SERVICE_UNIT: "kiteport-task.xml",
      LOCALAPPDATA: "C:\\Users\\theo\\AppData\\Local",
    });
    expect(unit?.path).toBe("C:\\Users\\theo\\AppData\\Local\\kiteport\\kiteport-task.xml");
  });
});
