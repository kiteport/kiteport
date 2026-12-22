import { describe, expect, it } from "vite-plus/test";

import { readCliOAuthCredentials, readOAuthSession } from "../src/oauth.ts";

const NO_HOME = "/nonexistent-kiteport-oauth-test-home";

describe("Claude OAuth credential sources", () => {
  it("reads KITEPORT_CLAUDE_ACCESS_TOKEN and KITEPORT_CLAUDE_ORG_UUID from the env", () => {
    const credentials = readCliOAuthCredentials({
      platform: "linux",
      env: {
        KITEPORT_CLAUDE_ACCESS_TOKEN: "  sk-ant-oat01-env  ",
        KITEPORT_CLAUDE_ORG_UUID: " org-env ",
      },
      homedir: NO_HOME,
    });
    expect(credentials).toEqual({
      accessToken: "sk-ant-oat01-env",
      organizationUuid: "org-env",
      source: "env",
    });
  });

  it("prefers the env token over the keychain login", () => {
    const credentials = readCliOAuthCredentials({
      platform: "darwin",
      env: { KITEPORT_CLAUDE_ACCESS_TOKEN: "env-token" },
      homedir: NO_HOME,
      readKeychain: () =>
        JSON.stringify({
          claudeAiOauth: { accessToken: "keychain-token", organizationUuid: "org-k" },
        }),
    });
    expect(credentials?.source).toBe("env");
    expect(credentials?.accessToken).toBe("env-token");
    expect(credentials?.organizationUuid).toBeUndefined();
  });

  it("ignores a blank env token and falls through", () => {
    const credentials = readCliOAuthCredentials({
      platform: "linux",
      env: { KITEPORT_CLAUDE_ACCESS_TOKEN: "   " },
      homedir: NO_HOME,
    });
    expect(credentials).toBeUndefined();
  });

  it("reports the env override as an authenticated, non-expired session", () => {
    const session = readOAuthSession(1_000, {
      platform: "linux",
      env: {
        KITEPORT_CLAUDE_ACCESS_TOKEN: "env-token",
        KITEPORT_CLAUDE_ORG_UUID: "org-env",
      },
      homedir: NO_HOME,
    });
    expect(session.credentials?.source).toBe("env");
    expect(session.expired).toBe(false);
    expect(session.organizationUuid).toBe("org-env");
  });
});
