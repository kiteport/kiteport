// oxlint-disable effecttsgo/node-builtin-import -- the runtime keeps its state database in a temporary home
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";

import { getCloudRuntime, savedEnvironmentId, type CloudRuntime } from "./CloudRuntime.ts";

describe("the cloud environment for new threads", () => {
  let home: string;
  let runtime: CloudRuntime;
  /** Runs while the list of environments loads. */
  let whileLoading: () => void;
  const environment = (id: string, archived = false) => ({
    id,
    name: id,
    description: "",
    archived,
    configType: undefined,
    networking: undefined,
    raw: {},
  });

  beforeEach(() => {
    vi.stubEnv("KITEPORT_ENVIRONMENT_ID", undefined);
    home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kiteport-runtime-"));
    runtime = getCloudRuntime(home);
    whileLoading = () => {};
    vi.spyOn(runtime.client, "listEnvironments").mockImplementation(async () => {
      whileLoading();
      return [environment("env_archived", true), environment("env_1"), environment("env_2")];
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    runtime.close();
    NodeFS.rmSync(home, { recursive: true, force: true });
  });

  it("is the first active one when none is saved, and stays that one", async () => {
    expect(await runtime.resolveEnvironmentId()).toBe("env_1");
    expect(savedEnvironmentId(runtime.store)).toBe("env_1");
  });

  it("is the saved one, without a request", async () => {
    runtime.store.setKv("default-environment-id", "env_2");
    expect(await runtime.resolveEnvironmentId()).toBe("env_2");
    expect(runtime.client.listEnvironments).not.toHaveBeenCalled();
  });

  it("is the one that `kiteport up` saves while the list loads", async () => {
    whileLoading = () => runtime.store.setKv("default-environment-id", "env_2");
    expect(await runtime.resolveEnvironmentId()).toBe("env_2");
    expect(savedEnvironmentId(runtime.store)).toBe("env_2");
  });
});
