import { serviceTaskIsDisabled, serviceUnitProgramOf } from "../cloud/serviceProtocol.ts";

type Schtasks = (...args: ReadonlyArray<string>) => Promise<{ readonly stdout: string }>;
interface TaskNames {
  readonly current: string;
  readonly legacy: string;
}

/**
 * Kiteport up to 1.1.2 registered its Windows task under the name T3 Code uses, so a task with this
 * name is T3 Code's unless it starts Kiteport. No Effect here: the standalone launcher loads this.
 */
export const legacyServiceTaskName = (domain: string, userName: string) =>
  `t3code-${domain}-${userName}`;

export const isKiteportServiceTask = (taskXml: string): boolean =>
  /[\\/]kiteport(\.exe)?$/i.test(serviceUnitProgramOf(taskXml.replaceAll("&quot;", '"')) ?? "");

const queryTask = (schtasks: Schtasks, name: string): Promise<string | undefined> =>
  schtasks("/Query", "/TN", name, "/XML").then(
    ({ stdout }) => stdout,
    () => undefined,
  );

const queryLegacyTask = async (schtasks: Schtasks, name: string): Promise<string | undefined> => {
  const task = await queryTask(schtasks, name);
  return task !== undefined && isKiteportServiceTask(task) ? task : undefined;
};

/** The name this service's task is registered under: the old one until something moves it. */
export async function registeredServiceTaskName(
  names: TaskNames,
  schtasks: Schtasks,
): Promise<string> {
  if ((await queryTask(schtasks, names.current)) !== undefined) return names.current;
  return (await queryLegacyTask(schtasks, names.legacy)) === undefined
    ? names.current
    : names.legacy;
}

/**
 * `kiteport update` of 1.1.2 registers the new version with its own code, so under the old name.
 * The launcher that task starts calls this first. True means that a task with the new name has
 * taken over and this launcher has to leave.
 *
 * An enabled task exists at every moment. While both do, the launcher lock lets only one serve.
 */
export async function moveLegacyServiceTask(
  names: TaskNames,
  unitPath: string,
  schtasks: Schtasks,
): Promise<boolean> {
  // Read again right before the deletion: T3 Code can register its own task at any time.
  const deleteLegacy = async () => {
    if ((await queryLegacyTask(schtasks, names.legacy)) === undefined) return;
    await schtasks("/Delete", "/TN", names.legacy, "/F");
  };
  const legacy = await queryLegacyTask(schtasks, names.legacy);
  // The CLI disables the task while it installs or repairs, and then moves it itself.
  if (legacy === undefined || serviceTaskIsDisabled(legacy)) return false;
  const current = await queryTask(schtasks, names.current);
  if (current !== undefined && !serviceTaskIsDisabled(current)) {
    // Left by a move that was cut short, or registered again by 1.1.2.
    await deleteLegacy();
    return false;
  }
  await schtasks("/Create", "/XML", unitPath, "/TN", names.current, "/F");
  try {
    await deleteLegacy();
  } catch (error) {
    // Two tasks would start a launcher each, and the old one cannot go.
    await schtasks("/Delete", "/TN", names.current, "/F");
    throw error;
  }
  // Without this its own trigger starts it within a minute.
  await schtasks("/Run", "/TN", names.current).catch(() => undefined);
  return true;
}
