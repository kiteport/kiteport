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
 */
export async function moveLegacyServiceTask(
  names: TaskNames,
  unitPath: string,
  schtasks: Schtasks,
): Promise<boolean> {
  if ((await queryTask(schtasks, names.current)) !== undefined) return false;
  const legacy = await queryLegacyTask(schtasks, names.legacy);
  // The CLI disables the task while it installs or repairs, and then moves it itself.
  if (legacy === undefined || serviceTaskIsDisabled(legacy)) return false;
  await schtasks("/Change", "/TN", names.legacy, "/DISABLE");
  try {
    await schtasks("/Create", "/XML", unitPath, "/TN", names.current, "/F");
  } catch (error) {
    await schtasks("/Change", "/TN", names.legacy, "/ENABLE");
    throw error;
  }
  // Without this its own trigger starts it within a minute.
  await schtasks("/Run", "/TN", names.current).catch(() => undefined);
  // A disabled task that stays does nothing, and the next install deletes it.
  await schtasks("/Delete", "/TN", names.legacy, "/F").catch(() => undefined);
  return true;
}
