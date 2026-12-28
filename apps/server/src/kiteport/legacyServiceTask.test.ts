import { describe, expect, it } from "@effect/vitest";

import { renderBootServiceTask } from "../cloud/bootService.ts";
import { disabledServiceTask } from "../cloud/serviceProtocol.ts";
import {
  registerServiceTask,
  serviceTaskName,
  serviceUnitFromEnvironment,
} from "../serviceLauncher.ts";
import {
  isKiteportServiceTask,
  legacyServiceTaskName,
  moveLegacyServiceTask,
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

  const unitPath = "C:\\Users\\theo\\AppData\\Local\\kiteport\\kiteport-task.xml";
  /** Task Scheduler with these tasks. `before` runs ahead of each command and can refuse it. */
  const scheduler = (tasks: Record<string, string>, before = (_command: string) => {}) => {
    const calls: Array<string> = [];
    const enabledTasks: Array<number> = [];
    const schtasks = async (...args: ReadonlyArray<string>) => {
      const [verb = ""] = args;
      const name = args[args.indexOf("/TN") + 1] ?? "";
      if (verb !== "/Query") calls.push(`${verb} ${name}`);
      before(`${verb} ${name}`);
      if (verb === "/Create") tasks[name] = kiteportTask;
      const task = tasks[name];
      if (task === undefined) throw new Error("The system cannot find the file specified.");
      if (args.includes("/DISABLE")) tasks[name] = disabledServiceTask(task);
      if (args.includes("/ENABLE")) tasks[name] = kiteportTask;
      if (verb === "/Delete") delete tasks[name];
      enabledTasks.push(Object.values(tasks).filter((xml) => xml === kiteportTask).length);
      return { stdout: task };
    };
    return {
      tasks,
      calls,
      enabledTasks,
      schtasks,
      move: () => moveLegacyServiceTask(names, unitPath, schtasks),
    };
  };
  const refuse = (refused: string) => (command: string) => {
    if (command === refused) throw new Error("Access is denied.");
  };

  // `kiteport update` of 1.1.2 installs the new version with its own code, under the old name.
  it("moves when the launcher starts under the old name", async () => {
    const { tasks, calls, enabledTasks, move } = scheduler({ [names.legacy]: kiteportTask });
    expect(await move()).toBe(true);
    expect(tasks).toEqual({ [names.current]: kiteportTask });
    expect(calls).toEqual([
      `/Create ${names.current}`,
      `/Delete ${names.legacy}`,
      `/Run ${names.current}`,
    ]);
    // A power cut at any point leaves a task that starts the service.
    expect(Math.min(...enabledTasks)).toBe(1);
    // The launcher that the new task starts has nothing left to move.
    expect(await move()).toBe(false);
  });

  it.each([
    { what: "T3 Code's task", tasks: { [names.legacy]: t3CodeTask } },
    {
      what: "a task the CLI is moving",
      tasks: { [names.legacy]: disabledServiceTask(kiteportTask) },
    },
    {
      what: "T3 Code's task beside its own",
      tasks: { [names.current]: kiteportTask, [names.legacy]: t3CodeTask },
    },
  ])("leaves $what alone when the launcher starts", async ({ tasks }) => {
    const { calls, move } = scheduler({ ...tasks });
    expect(await move()).toBe(false);
    expect(calls).toEqual([]);
  });

  it("does not delete a task that T3 Code registers during the move", async () => {
    const tasks: Record<string, string> = { [names.legacy]: kiteportTask };
    const { move } = scheduler(tasks, (command) => {
      if (command === `/Create ${names.current}`) tasks[names.legacy] = t3CodeTask;
    });
    expect(await move()).toBe(true);
    expect(tasks).toEqual({ [names.current]: kiteportTask, [names.legacy]: t3CodeTask });
  });

  it("removes an old task that is back beside the new one, and keeps serving", async () => {
    const { tasks, move } = scheduler({
      [names.current]: kiteportTask,
      [names.legacy]: kiteportTask,
    });
    expect(await move()).toBe(false);
    expect(tasks).toEqual({ [names.current]: kiteportTask });
  });

  it("does not count its own disabled task as the replacement", async () => {
    const { tasks, enabledTasks, move } = scheduler({
      [names.current]: disabledServiceTask(kiteportTask),
      [names.legacy]: kiteportTask,
    });
    expect(await move()).toBe(true);
    expect(tasks).toEqual({ [names.current]: kiteportTask });
    expect(Math.min(...enabledTasks)).toBe(1);
  });

  it.each([`/Create ${names.current}`, `/Delete ${names.legacy}`])(
    "keeps the old task when %s is refused",
    async (command) => {
      const { tasks, enabledTasks, move } = scheduler(
        { [names.legacy]: kiteportTask },
        refuse(command),
      );
      await expect(move()).rejects.toThrow("Access is denied.");
      expect(tasks).toEqual({ [names.legacy]: kiteportTask });
      expect(Math.min(...enabledTasks)).toBe(1);
    },
  );

  it("does not register over a task that became T3 Code's", async () => {
    const { calls, schtasks } = scheduler({ [names.legacy]: t3CodeTask });
    await expect(registerServiceTask(unitPath, names.legacy, schtasks)).rejects.toThrow(
      "does not start Kiteport",
    );
    expect(calls).toEqual([]);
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
