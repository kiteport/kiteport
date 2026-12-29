import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Children, type ReactNode } from "react";

import { readPrimaryEnvironmentId } from "~/state/environments";

/**
 * Names Kiteport's CLI, and its versions (`t3@1.2.3`), in text that is already translated. Editing the message itself would change
 * its hash, and with it an entry in every upstream language catalog.
 */
export const kiteportCommands = (text: string): string =>
  text.replace(/(?<![\w@/.-])t3(?![\w/]|\.\w|-(?!Befehl|kommando))/gu, "kiteport");

/**
 * Text about one machine. Only the primary environment is known to be Kiteport, because it serves
 * this page; on any other machine `t3` can be the T3 Code install.
 */
export const commandsOn = (
  environmentId: EnvironmentId | null,
  text: string,
  primaryEnvironmentId = readPrimaryEnvironmentId(),
): string => (environmentId === primaryEnvironmentId ? kiteportCommands(text) : text);

/** `<code>` for a command inside `<T>`, whose hash does not include the element's type. */
export function KiteportCommand({ children }: { readonly children: ReactNode }) {
  return (
    <code>
      {Children.map(children, (child) =>
        typeof child === "string" ? kiteportCommands(child) : child,
      )}
    </code>
  );
}
