import { describe, expect, it } from "vite-plus/test";

import {
  BETA,
  buildRequestHeaders,
  resolveTransportProfile,
  transportProfile,
  unsupportedTransportWarning,
} from "../src/transport.ts";

describe("transport profiles", () => {
  it("keeps each profile's client identity consistent", () => {
    const ios = transportProfile("ios");
    const iosHeaders = ios.headers({
      deviceId: "11111111-2222-3333-4444-555555555555",
      timeZone: "Europe/Warsaw",
      requestId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      accountUuid: "22222222-3333-4444-8555-666666666666",
    });
    expect(iosHeaders["anthropic-client-platform"]).toBe("ios");
    expect(iosHeaders["anthropic-client-app"]).toBe("com.anthropic.claude");
    expect(iosHeaders["anthropic-client-version"]).toBe("1.261223.19");
    expect(iosHeaders["anthropic-client-build"]).toBe("51494958882");
    expect(iosHeaders["anthropic-client-os-version"]).toBe("27.2.1");
    expect(iosHeaders["anthropic-client-form-factor"]).toBeUndefined();
    expect(iosHeaders["anthropic-client-timezone"]).toBe("Europe/Warsaw");
    expect(iosHeaders["anthropic-device-id"]).toBe("11111111-2222-3333-4444-555555555555");
    expect(iosHeaders["user-agent"]).toBe("Claude/51494958882 CFNetwork/3896.200.61 Darwin/27.2.0");
    expect(iosHeaders["accept-language"]).toBe("en-PL, pl-PL;q=0.9");
    expect(iosHeaders["anthropic-client-capabilities"]).toContain("session_end_code_v1");
    expect(iosHeaders["x-client-request-id"]).toBe("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
    expect(iosHeaders["x-expected-account"]).toBe("22222222-3333-4444-8555-666666666666");
    const generated = ios.headers({ deviceId: "d" });
    expect(generated["x-client-request-id"]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(generated["x-expected-account"]).toBeUndefined();
    expect(
      ios.headers({ deviceId: "d", formFactor: "tablet" })["anthropic-client-form-factor"],
    ).toBe("tablet");
    expect(
      ios.headers({ deviceId: "d", clientVersion: "9.9.9", clientBuild: "123" })["user-agent"],
    ).toBe("Claude/123 CFNetwork/3896.200.61 Darwin/27.2.0");

    const android = transportProfile("android");
    const androidHeaders = android.headers({
      deviceId: "11111111-2222-3333-4444-555555555555",
      timeZone: "Europe/Warsaw",
    });
    expect(androidHeaders["anthropic-client-platform"]).toBe("android");
    expect(androidHeaders["anthropic-client-app"]).toBe("com.anthropic.claude");
    expect(androidHeaders["anthropic-client-version"]).toBe("1.261223.19");
    expect(androidHeaders["anthropic-client-build"]).toBe("26122319");
    expect(androidHeaders["anthropic-client-os-version"]).toBe("36");
    expect(androidHeaders["anthropic-client-timezone"]).toBe("Europe/Warsaw");
    expect(androidHeaders["anthropic-device-id"]).toBe("11111111-2222-3333-4444-555555555555");
    expect(androidHeaders["anthropic-client-form-factor"]).toBeUndefined();
    expect(androidHeaders["user-agent"]).toBe(
      "Claude com.anthropic.claude/1.261223.19 (Android 36) Claude/1.261223.19",
    );
    expect(androidHeaders["accept-language"]).toBe("en-US");
    expect(android.headers({ deviceId: "d", formFactor: "computer" })["user-agent"]).toContain(
      "(Android 36) large-device Claude/1.261223.19",
    );
    expect(
      android.headers({ deviceId: "d", osVersion: "37", clientBuild: "123" })[
        "anthropic-client-os-version"
      ],
    ).toBe("37");
    expect(
      android.headers({ deviceId: "d", osVersion: "37", clientBuild: "123" })["user-agent"],
    ).toContain("(Android 37)");

    const cli = transportProfile("cli-oauth");
    expect(cli.headers({ deviceId: "d" })["user-agent"]).toContain("claude-cli/");
    expect(cli.headers({ deviceId: "d" })["anthropic-client-platform"]).toBe("claude_code_cli");
  });

  it("auto resolves to the profile that matches the CLI OAuth bearer", () => {
    expect(resolveTransportProfile("auto").id).toBe("cli-oauth");
    expect(resolveTransportProfile(undefined).id).toBe("cli-oauth");
    expect(resolveTransportProfile("ios").id).toBe("ios");
    expect(resolveTransportProfile("android").id).toBe("android");
    expect(resolveTransportProfile("bogus").id).toBe("cli-oauth");
  });

  it("falls back from the removed web profile and says so", () => {
    expect(resolveTransportProfile("web").id).toBe("cli-oauth");
    expect(unsupportedTransportWarning(" web ")).toBe(
      "KITEPORT_TRANSPORT=web is not supported, so Kiteport uses cli-oauth. Supported values: auto, ios, android, cli-oauth.",
    );
    for (const honored of [undefined, "", "auto", "iOS", "android", "cli-oauth"]) {
      expect(unsupportedTransportWarning(honored)).toBeUndefined();
    }
  });

  it("adds auth, version, org and beta headers without mixing profiles", () => {
    const headers = buildRequestHeaders({
      profile: transportProfile("ios"),
      deviceId: "dev",
      token: "tok",
      organizationUuid: "org",
      accountUuid: "acct",
      requestId: "req-1",
      beta: BETA.environments,
    });
    expect(headers.authorization).toBe("Bearer tok");
    expect(headers["anthropic-version"]).toBe("2023-06-01");
    expect(headers["x-organization-uuid"]).toBe("org");
    expect(headers["x-expected-account"]).toBe("acct");
    expect(headers["x-client-request-id"]).toBe("req-1");
    expect(headers["anthropic-beta"]).toBe("environments-2025-11-01");
    expect(headers["anthropic-client-platform"]).toBe("ios");
    expect(headers.cookie).toBeUndefined();
    // The ios profile keeps the captured relative header order for the headers it owns.
    const order = Object.keys(headers);
    expect(order.indexOf("x-client-request-id")).toBeLessThan(order.indexOf("user-agent"));
    expect(order.indexOf("user-agent")).toBeLessThan(order.indexOf("x-expected-account"));
    expect(order.indexOf("anthropic-client-app")).toBeLessThan(
      order.indexOf("anthropic-client-build"),
    );
    expect(order.indexOf("anthropic-version")).toBeLessThan(order.indexOf("x-organization-uuid"));
    expect(order.indexOf("x-organization-uuid")).toBeLessThan(
      order.indexOf("anthropic-client-platform"),
    );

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
    expect(androidHeaders["anthropic-client-version"]).toBe("1.261223.19");
    expect(androidHeaders["anthropic-client-build"]).toBe("26122319");
    expect(androidHeaders["anthropic-client-os-version"]).toBe("36");
    expect(androidHeaders["anthropic-device-id"]).toBe("dev");
    expect(androidHeaders["anthropic-client-timezone"]).toBeTruthy();
    expect(androidHeaders["user-agent"]).toBe(
      "Claude com.anthropic.claude/1.261223.19 (Android 36) Claude/1.261223.19",
    );
  });
});
