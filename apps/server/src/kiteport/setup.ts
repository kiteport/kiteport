import type * as CliError from "effect/cli/CliError";
import type * as Effect from "effect/Effect";
import type * as PlatformError from "effect/PlatformError";

/** What a restart does to turns: T3 Code cuts them off, but their cloud sessions go on. */
export const RESTART_EFFECT = "Running turns stop in T3 Code, not in the cloud.";

/**
 * The port for service.env, and the entry a rollback puts there. `checkMove` is set when an
 * installed service must restart to listen on the port. It checks that restart, and its failure
 * rolls back like a failed restart.
 */
interface ServicePort {
  readonly number: number;
  readonly previous: string | undefined;
  readonly checkMove:
    | ((outcome: "restarted" | "queued" | "skipped") => Effect.Effect<void, CliError.UserError>)
    | undefined;
}

/** Whether a port can be used depends on LAN, which T3 Code's picker may still have to ask for. */
export type PlanServicePort = (
  lan: boolean,
) => Effect.Effect<ServicePort, CliError.UserError | PlatformError.PlatformError>;

/**
 * Flags for a hint that sends someone to `kiteport up` to let other devices in. In a terminal it asks
 * which connections to allow; elsewhere it asks nothing and keeps the current ones.
 */
export const accessHintArgs = (): ReadonlyArray<string> =>
  process.stdin.isTTY && process.stdout.isTTY ? [] : ["--lan"];
