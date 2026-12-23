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
    expect(iosHeaders["anthropic-client-version"]).toBe("1.261221.19");
    expect(iosHeaders["anthropic-client-build"]).toBe("50957381539");
    expect(iosHeaders["anthropic-client-os-version"]).toBe("26.2");
    expect(iosHeaders["anthropic-client-form-factor"]).toBe("phone");
    expect(iosHeaders["anthropic-client-timezone"]).toBe("Europe/Warsaw");
    expect(iosHeaders["anthropic-device-id"]).toBe("11111111-2222-3333-4444-555555555555");
    expect(iosHeaders["user-agent"]).toContain("Claude/1.261221.19");
    expect(
      ios.headers({ deviceId: "d", formFactor: "tablet" })["anthropic-client-form-factor"],
    ).toBe("tablet");

    const android = transportProfile("android");
    const androidHeaders = android.headers({
      deviceId: "11111111-2222-3333-4444-555555555555",
      timeZone: "Europe/Warsaw",
    });
    expect(androidHeaders["anthropic-client-platform"]).toBe("android");
    expect(androidHeaders["anthropic-client-app"]).toBe("com.anthropic.claude");
    expect(androidHeaders["anthropic-client-version"]).toBe("1.261221.19");
    expect(androidHeaders["anthropic-client-build"]).toBe("26122119");
    expect(androidHeaders["anthropic-client-os-version"]).toBe("36");
    expect(androidHeaders["anthropic-client-timezone"]).toBe("Europe/Warsaw");
    expect(androidHeaders["anthropic-device-id"]).toBe("11111111-2222-3333-4444-555555555555");
    expect(androidHeaders["anthropic-client-form-factor"]).toBeUndefined();
    expect(androidHeaders["user-agent"]).toBe(
      "Claude com.anthropic.claude/1.261221.19 (Android 36) Claude/1.261221.19",
    );
    expect(androidHeaders["accept-language"]).toBe("en-US");
    expect(android.headers({ deviceId: "d", formFactor: "computer" })["user-agent"]).toContain(
      "(Android 36) large-device Claude/1.261221.19",
    );
    expect(
      android.headers({ deviceId: "d", osVersion: "37", clientBuild: "123" })[
        "anthropic-client-os-version"
      ],
    ).toBe("37");
    expect(
      android.headers({ deviceId: "d", osVersion: "37", clientBuild: "123" })["user-agent"],
    ).toContain("(Android 37)");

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

    const androidHeaders = buildRequestHeaders({
      profile: transportProfile("android"),
      deviceId: "dev",
      token: "tok",
      organizationUuid: "org",
      beta: BETA.ccrByoc,
    });
    expect(androidHeaders.authorization).toBe("Bearer tok");
    expect(androidHeaders["anthropic-version"]).toBe("2023-06-01");
    expect(androidHeaders["x-organization-uuid"]).toBe("org");
    expect(androidHeaders["anthropic-beta"]).toBe("ccr-byoc-2025-07-29");
    expect(androidHeaders["anthropic-client-platform"]).toBe("android");
    expect(androidHeaders["anthropic-client-app"]).toBe("com.anthropic.claude");
    expect(androidHeaders["anthropic-client-version"]).toBe("1.261221.19");
    expect(androidHeaders["anthropic-client-build"]).toBe("26122119");
    expect(androidHeaders["anthropic-client-os-version"]).toBe("36");
    expect(androidHeaders["anthropic-device-id"]).toBe("dev");
    expect(androidHeaders["anthropic-client-timezone"]).toBeTruthy();
    expect(androidHeaders["user-agent"]).toBe(
      "Claude com.anthropic.claude/1.261221.19 (Android 36) Claude/1.261221.19",
    );
  });
});
