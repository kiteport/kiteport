import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { BOOT_SERVICE_UNIT_FILE } from "../cloud/bootService.ts";
import type { DropIn, ProtectionPlan } from "../cloud/serviceProtection.ts";

/** What T3 Code calls its drop-ins, and what Kiteport up to 1.1.2 called its own. */
export const LEGACY_PROTECT_DROP_IN = "90-t3code-protect.conf";
const T3_CODE_UNIT_FILE = "t3code.service";

export interface LegacyProtection {
  /** Kiteport's drop-ins under T3 Code's name, to remove. */
  readonly system: ReadonlyArray<DropIn>;
  /** Ends with the one that proves the others are Kiteport's, so an interrupted run can repeat. */
  readonly user: ReadonlyArray<DropIn>;
  /** The one of T3 Code that makes the others its own, should it appear before they are removed. */
  readonly t3CodeProof: string;
  /** Left in place, because T3 Code protects itself with them or may do so. */
  readonly kept: ReadonlyArray<DropIn>;
  readonly keptFor: "t3code" | "unknown";
}

/**
 * Both products wrote the same contents to the same files, except for the one beside their own
 * service. Kiteport's there and none of T3 Code's means that Kiteport wrote the rest too.
 */
export const readLegacyProtection = Effect.fn("kiteport.legacy_protection.read")(function* (
  plan: ProtectionPlan,
): Effect.fn.Return<LegacyProtection, never, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  const exists = ({ path }: DropIn) => fs.exists(path).pipe(Effect.orElseSucceed(() => false));
  const legacy = (dropIn: DropIn): DropIn => ({
    ...dropIn,
    path: `${dropIn.path.slice(0, dropIn.path.lastIndexOf("/"))}/${LEGACY_PROTECT_DROP_IN}`,
  });
  const isProof = ({ unit }: DropIn) => unit === BOOT_SERVICE_UNIT_FILE;
  const proof = plan.user.filter(isProof).map(legacy);
  const t3CodeProof = (proof[0]?.path ?? "").replace(
    `/${BOOT_SERVICE_UNIT_FILE}.d/`,
    `/${T3_CODE_UNIT_FILE}.d/`,
  );
  const hasProof = (yield* Effect.filter(proof, exists)).length > 0;
  const system = yield* Effect.filter(plan.system.map(legacy), exists);
  const user = yield* Effect.filter(
    [plan.managerDefaults, ...plan.user.filter((dropIn) => !isProof(dropIn))].map(legacy),
    exists,
  );
  // Undefined when that cannot be read, which does not mean that T3 Code has none.
  const protectsT3Code = yield* fs
    .exists(t3CodeProof)
    .pipe(Effect.orElseSucceed((): boolean | undefined => undefined));
  if (hasProof && protectsT3Code === false) {
    return { system, user: [...user, ...proof], t3CodeProof, kept: [], keptFor: "unknown" };
  }
  // Shared drop-ins on their own are another user's.
  const kept = [...system, ...user];
  return {
    system: [],
    user: hasProof && protectsT3Code === true ? proof : [],
    t3CodeProof,
    kept: kept.every((dropIn) => dropIn.shared === true) ? [] : kept,
    keptFor: protectsT3Code === true ? "t3code" : "unknown",
  };
});

/** `user` at the time of removal: T3 Code may have protected itself since it was read. */
export const removableUserDropIns = Effect.fn("kiteport.legacy_protection.removable")(function* (
  legacy: LegacyProtection,
) {
  const fs = yield* FileSystem.FileSystem;
  const taken = yield* fs.exists(legacy.t3CodeProof).pipe(Effect.orElseSucceed(() => true));
  return taken ? legacy.user.slice(-1) : legacy.user;
});

/** What `protect` and `--undo` say about old drop-ins they leave; T3 Code's own go unmentioned. */
export function formatKeptProtection(legacy: LegacyProtection): ReadonlyArray<string> {
  if (legacy.kept.length === 0) return [];
  if (legacy.keptFor === "t3code") {
    return legacy.user.length === 0
      ? []
      : ["Kept, because T3 Code protects itself with them:", ...legacy.kept.map(formatPath)];
  }
  return [
    "Kept, because nothing shows whether T3 Code or an old Kiteport wrote them:",
    ...legacy.kept.map(formatPath),
    "If you never ran `t3 service protect`, you can delete them.",
  ];
}

const formatPath = ({ path }: DropIn) => `  ${path}`;
