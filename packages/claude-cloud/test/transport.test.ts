import { describe, expect, it } from "vite-plus/test";

import {
  BETA,
  buildRequestHeaders,
  resolveTransportProfile,
  transportProfile,
} from "../src/transport.ts";

describe("transport profiles", () => {
  it("keeps each profile's client identity consistent", () => {
    const ios = transportProfile("ios");
    const iosHeaders = ios.headers({
      deviceId: "11111111-2222-3333-4444-555555555555",
      timeZone: "Europe/Warsaw",
    });
    expect(iosHeaders["anthropic-client-platform"]).toBe("ios");
    expect(iosHeaders["anthropic-client-app"]).toBe("com.anthropic.claude");
    expect(iosHeaders["anthropic-client-version"]).toBe("1.261218.19");
    expect(iosHeaders["anthropic-client-build"]).toBe("50433805564");
    expect(iosHeaders["anthropic-client-os-version"]).toBe("26.2");
    expect(iosHeaders["anthropic-client-form-factor"]).toBe("phone");
    expect(iosHeaders["anthropic-client-timezone"]).toBe("Europe/Warsaw");
    expect(iosHeaders["anthropic-device-id"]).toBe("11111111-2222-3333-4444-555555555555");
    expect(iosHeaders["user-agent"]).toContain("Claude/1.261218.19");
    expect(
      ios.headers({ deviceId: "d", formFactor: "tablet" })["anthropic-client-form-factor"],
    ).toBe("tablet");

    const android = transportProfile("android");
    const androidHeaders = android.headers({ deviceId: "d" });
    expect(androidHeaders["anthropic-client-platform"]).toBe("android");
    expect(androidHeaders["anthropic-client-app"]).toBe("com.anthropic.claude");
    expect(androidHeaders["user-agent"]).toContain("Android");

    const web = transportProfile("web");
    expect(web.headers({ deviceId: "d" })["anthropic-client-platform"]).toBe("web_claude_ai");
    expect(web.headers({ deviceId: "d" })["anthropic-client-app"]).toBeUndefined();

    const cli = transportProfile("cli-oauth");
    expect(cli.headers({ deviceId: "d" })["user-agent"]).toContain("claude-cli/");
    expect(cli.headers({ deviceId: "d" })["anthropic-client-platform"]).toBe("web_claude_ai");
  });

  it("auto resolves to the mobile profile first", () => {
    expect(resolveTransportProfile("auto").id).toBe("ios");
    expect(resolveTransportProfile(undefined).id).toBe("ios");
    expect(resolveTransportProfile("auto", { mobileAvailable: false, hasOAuth: true }).id).toBe(
      "cli-oauth",
    );
    expect(resolveTransportProfile("auto", { mobileAvailable: false, hasOAuth: false }).id).toBe(
      "web",
    );
    expect(resolveTransportProfile("android").id).toBe("android");
    expect(resolveTransportProfile("bogus").id).toBe("ios");
  });

  it("adds auth, version, org and beta headers without mixing profiles", () => {
    const headers = buildRequestHeaders({
      profile: transportProfile("ios"),
      deviceId: "dev",
      token: "tok",
      organizationUuid: "org",
      beta: BETA.environments,
    });
    expect(headers.authorization).toBe("Bearer tok");
    expect(headers["anthropic-version"]).toBe("2023-06-01");
    expect(headers["x-organization-uuid"]).toBe("org");
    expect(headers["anthropic-beta"]).toBe("environments-2025-11-01");
    expect(headers["anthropic-client-platform"]).toBe("ios");
    expect(headers.cookie).toBeUndefined();
  });
});
