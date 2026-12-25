// oxlint-disable effecttsgo/node-builtin-import -- test writes a temporary service.env
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";

import { configuredRuntimeSettings } from "./cli.ts";

describe("kiteport status settings", () => {
  let home: string;
  beforeEach(() => {
    home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kiteport-status-"));
    vi.stubEnv("KITEPORT_SESSION_SCOPE", undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    NodeFS.rmSync(home, { recursive: true, force: true });
  });

  it("reports the scope from the environment, with service.env winning as in the service", async () => {
    expect((await configuredRuntimeSettings(home)).sessionScope).toBe("shared");
    vi.stubEnv("KITEPORT_SESSION_SCOPE", "owned");
    expect((await configuredRuntimeSettings(home)).sessionScope).toBe("owned");
    vi.stubEnv("KITEPORT_SESSION_SCOPE", "shared");
    NodeFS.writeFileSync(
      NodePath.join(home, "service.env"),
      "KITEPORT_SESSION_SCOPE=owned\nKITEPORT_POLL_PROFILE=fast\n",
    );
    expect(await configuredRuntimeSettings(home)).toMatchObject({
      sessionScope: "owned",
      pollProfile: "fast",
    });
  });
});
