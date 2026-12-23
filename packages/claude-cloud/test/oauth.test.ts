// oxlint-disable effecttsgo/node-builtin-import -- tests use temp files and fixture reads
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { describe, expect, it } from "vite-plus/test";

import {
  buildBrowserOAuthAuthorizeUrl,
  CLAUDE_OAUTH_AUTHORIZE_URL,
  CLAUDE_OAUTH_CLIENT_ID,
  CLAUDE_OAUTH_PROFILE_URL,
  CLAUDE_OAUTH_TOKEN_URL,
  completeBrowserOAuthLogin,
  createOAuthPkce,
  exchangeBrowserOAuthCode,
  readBrowserOAuthRecord,
  readCliOAuthCredentials,
  readOAuthSession,
  refreshBrowserOAuthRecord,
  writeBrowserOAuthRecord,
  type BrowserOAuthRecord,
} from "../src/oauth.ts";

const NO_HOME = "/nonexistent-kiteport-oauth-test-home";
const fixturesDir = NodePath.join(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "fixtures",
);
const fixture = JSON.parse(
  NodeFS.readFileSync(NodePath.join(fixturesDir, "oauth-browser-exchange.json"), "utf8"),
) as {
  readonly token: Record<string, unknown>;
  readonly profile: Record<string, unknown>;
  readonly refreshedToken: Record<string, unknown>;
};

function tempHome(): string {
  return NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kiteport-oauth-test-"));
}

function withTempHome(run: (home: string) => void): void {
  const home = tempHome();
  try {
    run(home);
  } finally {
    NodeFS.rmSync(home, { recursive: true, force: true });
  }
}

function browserRecord(overrides: Partial<BrowserOAuthRecord> = {}): BrowserOAuthRecord {
  return {
    credentials: {
      accessToken: "browser-token",
      refreshToken: "browser-refresh-token",
      expiresAt: 10_000_000,
      scopes: ["user:profile", "user:sessions:claude_code"],
      subscriptionType: "max",
      organizationUuid: "org-browser",
      accountUuid: "account-browser",
      source: "browser",
    },
    account: {
      emailAddress: "browser@example.com",
      displayName: "Browser User",
      organizationUuid: "org-browser",
      organizationName: "Browser Org",
      subscriptionType: "max",
    },
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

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

  it("reads accountUuid from the credentials JSON", () => {
    const credentials = readCliOAuthCredentials({
      platform: "darwin",
      env: {},
      homedir: NO_HOME,
      readKeychain: () =>
        JSON.stringify({
          claudeAiOauth: { accessToken: "token", accountUuid: "account-uuid" },
        }),
    });
    expect(credentials?.accountUuid).toBe("account-uuid");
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

  it("persists browser-derived credentials at oauth.json with 0600 permissions", () => {
    withTempHome((home) => {
      const record = browserRecord();
      writeBrowserOAuthRecord(home, record);
      const file = NodePath.join(home, "oauth.json");
      expect(NodeFS.statSync(file).mode & 0o777).toBe(0o600);
      expect(readBrowserOAuthRecord(home)).toEqual(record);
    });
  });

  it("uses browser-derived credentials when no CLI credentials exist", () => {
    withTempHome((home) => {
      writeBrowserOAuthRecord(home, browserRecord());
      const session = readOAuthSession(1_000, {
        platform: "linux",
        env: {},
        homedir: NO_HOME,
        homeDir: home,
      });
      expect(session.credentials?.source).toBe("browser");
      expect(session.credentials?.accessToken).toBe("browser-token");
      expect(session.account.emailAddress).toBe("browser@example.com");
      expect(session.account.organizationName).toBe("Browser Org");
      expect(session.expired).toBe(false);
      expect(session.organizationUuid).toBe("org-browser");
    });
  });

  it("keeps env over CLI over browser precedence", () => {
    withTempHome((home) => {
      writeBrowserOAuthRecord(home, browserRecord());
      const keychain = () =>
        JSON.stringify({
          claudeAiOauth: { accessToken: "keychain-token", expiresAt: 10_000_000 },
        });
      const fromKeychain = readOAuthSession(1_000, {
        platform: "darwin",
        env: {},
        homedir: NO_HOME,
        homeDir: home,
        readKeychain: keychain,
      });
      expect(fromKeychain.credentials?.source).toBe("keychain");
      expect(fromKeychain.credentials?.accessToken).toBe("keychain-token");

      const fromEnv = readOAuthSession(1_000, {
        platform: "darwin",
        env: { KITEPORT_CLAUDE_ACCESS_TOKEN: "env-token" },
        homedir: NO_HOME,
        homeDir: home,
        readKeychain: keychain,
      });
      expect(fromEnv.credentials?.source).toBe("env");
      expect(fromEnv.credentials?.accessToken).toBe("env-token");
    });
  });

  it("falls back to browser credentials when the CLI login is expired", () => {
    withTempHome((home) => {
      writeBrowserOAuthRecord(home, browserRecord());
      const session = readOAuthSession(1_000, {
        platform: "darwin",
        env: {},
        homedir: NO_HOME,
        homeDir: home,
        readKeychain: () =>
          JSON.stringify({
            claudeAiOauth: { accessToken: "expired-keychain-token", expiresAt: 500 },
          }),
      });
      expect(session.credentials?.source).toBe("browser");
      expect(session.expired).toBe(false);
    });
  });

  it("reports missing and expired browser logins", () => {
    withTempHome((emptyHome) => {
      const missing = readOAuthSession(1_000, {
        platform: "linux",
        env: {},
        homedir: NO_HOME,
        homeDir: emptyHome,
      });
      expect(missing.credentials).toBeUndefined();
      expect(missing.expired).toBe(true);
      expect(missing.organizationUuid).toBeUndefined();
    });
    withTempHome((home) => {
      const expired = browserRecord({
        credentials: {
          accessToken: "expired-token",
          expiresAt: 500,
          source: "browser",
        },
      });
      writeBrowserOAuthRecord(home, expired);
      const session = readOAuthSession(1_000, {
        platform: "linux",
        env: {},
        homedir: NO_HOME,
        homeDir: home,
      });
      expect(session.credentials?.source).toBe("browser");
      expect(session.expired).toBe(true);
    });
    withTempHome((home) => {
      const refreshable = browserRecord({
        credentials: {
          accessToken: "expired-token",
          refreshToken: "refresh-token",
          expiresAt: 500,
          source: "browser",
        },
      });
      writeBrowserOAuthRecord(home, refreshable);
      const session = readOAuthSession(1_000, {
        platform: "linux",
        env: {},
        homedir: NO_HOME,
        homeDir: home,
      });
      expect(session.credentials?.source).toBe("browser");
      expect(session.expired).toBe(false);
    });
  });

  it("builds the browser OAuth authorize URL with PKCE and Claude Code scopes", () => {
    const pkce = createOAuthPkce();
    const expectedChallenge = NodeCrypto.createHash("sha256")
      .update(pkce.codeVerifier)
      .digest("base64url");
    expect(pkce.codeChallenge).toBe(expectedChallenge);
    expect(pkce.state.length).toBeGreaterThan(16);

    const url = new URL(
      buildBrowserOAuthAuthorizeUrl({
        redirectUri: "http://127.0.0.1:4567/callback",
        codeChallenge: pkce.codeChallenge,
        state: pkce.state,
      }),
    );
    expect(`${url.origin}${url.pathname}`).toBe(CLAUDE_OAUTH_AUTHORIZE_URL);
    expect(url.searchParams.get("code")).toBe("true");
    expect(url.searchParams.get("client_id")).toBe(CLAUDE_OAUTH_CLIENT_ID);
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:4567/callback");
    expect(url.searchParams.get("scope")).toContain("user:sessions:claude_code");
    expect(url.searchParams.get("code_challenge")).toBe(pkce.codeChallenge);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("state")).toBe(pkce.state);
  });

  it("exchanges an authorization code and persists the browser login with profile info", async () => {
    const home = tempHome();
    try {
      const calls: Array<{ url: string; init: RequestInit | undefined; body: unknown }> = [];
      const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ url, init, body });
        if (url === CLAUDE_OAUTH_TOKEN_URL) return jsonResponse(fixture.token);
        if (url === CLAUDE_OAUTH_PROFILE_URL) return jsonResponse(fixture.profile);
        return jsonResponse({}, 404);
      }) as typeof fetch;
      const record = await completeBrowserOAuthLogin(
        {
          homeDir: home,
          code: "auth-code-1",
          state: "state-1",
          codeVerifier: "verifier-1",
          redirectUri: "http://127.0.0.1:4567/callback",
        },
        { fetch: fetchImpl, now: () => 5_000_000 },
      );
      expect(calls[0]!.url).toBe(CLAUDE_OAUTH_TOKEN_URL);
      expect(calls[0]!.body).toEqual({
        grant_type: "authorization_code",
        code: "auth-code-1",
        redirect_uri: "http://127.0.0.1:4567/callback",
        client_id: CLAUDE_OAUTH_CLIENT_ID,
        code_verifier: "verifier-1",
        state: "state-1",
      });
      expect(calls[1]!.url).toBe(CLAUDE_OAUTH_PROFILE_URL);
      expect(new Headers(calls[1]!.init?.headers).get("authorization")).toBe(
        "Bearer sk-ant-oat01-example-access-token",
      );
      expect(record.credentials.source).toBe("browser");
      expect(record.credentials.accessToken).toBe("sk-ant-oat01-example-access-token");
      expect(record.credentials.refreshToken).toBe("sk-ant-ort01-example-refresh-token");
      expect(record.credentials.expiresAt).toBe(5_000_000 + 28_800_000);
      expect(record.credentials.refreshTokenExpiresAt).toBe(5_000_000 + 2_592_000_000);
      expect(record.credentials.subscriptionType).toBe("max");
      expect(record.credentials.organizationUuid).toBe("00000000-0000-4000-8000-000000000002");
      expect(record.account).toEqual({
        emailAddress: "user@example.com",
        displayName: "Example",
        organizationUuid: "00000000-0000-4000-8000-000000000002",
        organizationName: "Example Organization",
        subscriptionType: "max",
      });
      expect(readBrowserOAuthRecord(home)).toEqual(record);
    } finally {
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  });

  it("refreshes browser credentials, rotates the refresh token and keeps account info", async () => {
    const requests: Array<{ url: string; body: unknown }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      requests.push({ url, body });
      return jsonResponse(fixture.refreshedToken);
    }) as typeof fetch;
    const original = browserRecord({
      credentials: {
        accessToken: "old-access-token",
        refreshToken: "old-refresh-token",
        expiresAt: 500_000,
        scopes: ["user:profile", "user:sessions:claude_code"],
        source: "browser",
      },
    });
    const refreshed = await refreshBrowserOAuthRecord(original, {
      fetch: fetchImpl,
      now: () => 1_000_000,
    });
    expect(requests[0]!.url).toBe(CLAUDE_OAUTH_TOKEN_URL);
    expect(requests[0]!.body).toEqual({
      grant_type: "refresh_token",
      refresh_token: "old-refresh-token",
      client_id: CLAUDE_OAUTH_CLIENT_ID,
      scope: "user:profile user:sessions:claude_code",
    });
    expect(refreshed.credentials.accessToken).toBe("sk-ant-oat01-example-refreshed-token");
    expect(refreshed.credentials.refreshToken).toBe("sk-ant-ort01-example-rotated-refresh-token");
    expect(refreshed.credentials.expiresAt).toBe(1_000_000 + 28_800_000);
    expect(refreshed.account.emailAddress).toBe("user@example.com");
    expect(refreshed.account.displayName).toBe("Browser User");
    expect(refreshed.account.organizationName).toBe("Example Organization");
    expect(refreshed.credentials.organizationUuid).toBe("00000000-0000-4000-8000-000000000002");
  });

  it("surfaces OAuth endpoint errors without including the credentials in the message", async () => {
    const fetchImpl = (async () =>
      jsonResponse(
        { error: "invalid_grant", error_description: "Invalid 'code' in request." },
        400,
      )) as typeof fetch;
    await expect(
      exchangeBrowserOAuthCode(
        {
          code: "bad-code",
          state: "state-1",
          codeVerifier: "secret-verifier-value",
          redirectUri: "http://127.0.0.1:4567/callback",
        },
        { fetch: fetchImpl },
      ),
    ).rejects.toThrow("Claude OAuth token exchange failed: Invalid 'code' in request.");
    await expect(
      exchangeBrowserOAuthCode(
        {
          code: "bad-code",
          state: "state-1",
          codeVerifier: "secret-verifier-value",
          redirectUri: "http://127.0.0.1:4567/callback",
        },
        { fetch: fetchImpl },
      ),
    ).rejects.not.toThrow("secret-verifier-value");
  });
});
