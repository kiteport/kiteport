import { serviceUnitProgramOf } from "../cloud/serviceProtocol.ts";

/**
 * Kiteport up to 1.1.2 registered its Windows task under the name T3 Code uses, so a task with this
 * name is T3 Code's unless it starts Kiteport. No Effect here: the standalone launcher loads this.
 */
export const legacyServiceTaskName = (domain: string, userName: string) =>
  `t3code-${domain}-${userName}`;

export const isKiteportServiceTask = (taskXml: string): boolean =>
  /[\\/]kiteport\.exe$/i.test(serviceUnitProgramOf(taskXml.replaceAll("&quot;", '"')) ?? "");

/**
 * The name this service's task is registered under. An install that left the restart for later
 * keeps the old name, because the task that runs the service cannot be renamed.
 */
export async function registeredServiceTaskName(
  names: { readonly current: string; readonly legacy: string },
  schtasks: (...args: ReadonlyArray<string>) => Promise<{ readonly stdout: string }>,
): Promise<string> {
  const query = (name: string) =>
    schtasks("/Query", "/TN", name, "/XML").then(
      ({ stdout }) => stdout,
      () => undefined,
    );
  if ((await query(names.current)) !== undefined) return names.current;
  const legacy = await query(names.legacy);
  return legacy !== undefined && isKiteportServiceTask(legacy) ? names.legacy : names.current;
}
