// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, t3code/no-global-process-runtime -- OS keychain/credential reader and OAuth helpers run outside Effect
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ClaudeCloudError } from "./errors.ts";

export type OAuthCredentialSource = "keychain" | "file" | "env" | "browser";

export interface CliOAuthCredentials {
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly expiresAt?: number;
  readonly refreshTokenExpiresAt?: number;
  readonly scopes?: ReadonlyArray<string>;
  readonly subscriptionType?: string;
  readonly organizationUuid?: string;
  readonly accountUuid?: string;
  readonly source: OAuthCredentialSource;
}

export interface ClaudeCliAccount {
  readonly emailAddress?: string;
  readonly accountUuid?: string;
  readonly organizationUuid?: string;
  readonly organizationName?: string;
  readonly subscriptionType?: string;
  readonly displayName?: string;
}

export interface CliOAuthReadOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly homedir?: string;
  readonly readKeychain?: (service: string) => string | undefined;
}

export interface OAuthSessionOptions extends CliOAuthReadOptions {
  /** Kiteport home containing browser-derived OAuth credentials (`oauth.json`). */
  readonly homeDir?: string;
}

export interface BrowserOAuthRecord {
  readonly credentials: CliOAuthCredentials & { readonly source: "browser" };
  readonly account: ClaudeCliAccount;
}

export interface BrowserOAuthFetchOptions {
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

const KEYCHAIN_SERVICE = "Claude Code-credentials";

/** Claude Code OAuth client used by the browser-login authorization-code flow. */
export const CLAUDE_OAUTH_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
export const CLAUDE_OAUTH_AUTHORIZE_URL = "https://claude.ai/oauth/authorize";
export const CLAUDE_OAUTH_TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
export const CLAUDE_OAUTH_PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";
export const CLAUDE_OAUTH_SCOPES: ReadonlyArray<string> = [
  "user:profile",
  "user:inference",
  "user:sessions:claude_code",
  "user:mcp_servers",
  "user:file_upload",
];
const OAUTH_USER_AGENT = "anthropic-sdk-typescript/0.94.0 userOAuthProvider";
const OAUTH_BETA = "oauth-2025-04-20";
const BROWSER_OAUTH_FILENAME = "oauth.json";

function parseOAuthBlock(oauth: unknown): Omit<CliOAuthCredentials, "source"> | undefined {
  if (oauth === null || typeof oauth !== "object") return undefined;
  const value = oauth as Record<string, unknown>;
  const accessToken = value.accessToken;
  if (typeof accessToken !== "string" || accessToken.length === 0) return undefined;
  const num = (key: string): number | undefined =>
    typeof value[key] === "number" ? (value[key] as number) : undefined;
  const str = (key: string): string | undefined =>
    typeof value[key] === "string" ? (value[key] as string) : undefined;
  return {
    accessToken,
    ...(str("refreshToken") !== undefined ? { refreshToken: str("refreshToken")! } : {}),
    ...(num("expiresAt") !== undefined ? { expiresAt: num("expiresAt")! } : {}),
    ...(num("refreshTokenExpiresAt") !== undefined
      ? { refreshTokenExpiresAt: num("refreshTokenExpiresAt")! }
      : {}),
    ...(Array.isArray(value.scopes)
      ? { scopes: value.scopes.filter((s): s is string => typeof s === "string") }
      : {}),
    ...(str("subscriptionType") !== undefined
      ? { subscriptionType: str("subscriptionType")! }
      : {}),
    ...(str("organizationUuid") !== undefined
      ? { organizationUuid: str("organizationUuid")! }
      : {}),
    ...(str("accountUuid") !== undefined ? { accountUuid: str("accountUuid")! } : {}),
  };
}

function parseCredentialJson(raw: string): Omit<CliOAuthCredentials, "source"> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object") return undefined;
  return parseOAuthBlock((parsed as { claudeAiOauth?: unknown }).claudeAiOauth);
}

function parseAccountBlock(account: unknown): ClaudeCliAccount {
  if (account === null || typeof account !== "object") return {};
  const value = account as Record<string, unknown>;
  const str = (key: string): string | undefined =>
    typeof value[key] === "string" && (value[key] as string).length > 0
      ? (value[key] as string)
      : undefined;
  return {
    ...(str("emailAddress") !== undefined ? { emailAddress: str("emailAddress")! } : {}),
    ...(str("accountUuid") !== undefined ? { accountUuid: str("accountUuid")! } : {}),
    ...(str("organizationUuid") !== undefined
      ? { organizationUuid: str("organizationUuid")! }
      : {}),
    ...(str("organizationName") !== undefined
      ? { organizationName: str("organizationName")! }
      : {}),
    ...(str("subscriptionType") !== undefined
      ? { subscriptionType: str("subscriptionType")! }
      : {}),
    ...(str("displayName") !== undefined ? { displayName: str("displayName")! } : {}),
  };
}

/**
 * Read the Claude Code CLI's own OAuth login. On macOS that is the login keychain item; elsewhere
 * (or with a custom CLAUDE_CONFIG_DIR) the credentials file. The token is never logged.
 */
export function readCliOAuthCredentials(
  options: CliOAuthReadOptions = {},
): CliOAuthCredentials | undefined {
  const platform =
    options.platform ?? (typeof process === "undefined" ? "linux" : process.platform);
  const env = options.env ?? (typeof process === "undefined" ? {} : process.env);
  const home = options.homedir ?? NodeOS.homedir();
  const configDir = env.CLAUDE_CONFIG_DIR?.trim();
  const filePath = NodePath.join(
    configDir && configDir.length > 0 ? configDir : NodePath.join(home, ".claude"),
    ".credentials.json",
  );

  const envToken = env.KITEPORT_CLAUDE_ACCESS_TOKEN?.trim();
  if (envToken !== undefined && envToken.length > 0) {
    const orgUuid = env.KITEPORT_CLAUDE_ORG_UUID?.trim();
    return {
      accessToken: envToken,
      ...(orgUuid !== undefined && orgUuid.length > 0 ? { organizationUuid: orgUuid } : {}),
      source: "env",
    };
  }

  if (platform === "darwin" && !configDir) {
    try {
      const raw = (options.readKeychain ?? readKeychain)(KEYCHAIN_SERVICE);
      if (raw !== undefined) {
        const parsed = parseCredentialJson(raw);
        if (parsed !== undefined) return { ...parsed, source: "keychain" };
      }
    } catch {
      // Keychain access denied or item missing: fall through to the file.
    }
  }
  try {
    const raw = NodeFS.readFileSync(filePath, "utf8");
    const parsed = parseCredentialJson(raw);
    if (parsed !== undefined) return { ...parsed, source: "file" };
  } catch {
    // Not logged in through the CLI.
  }
  return undefined;
}

function readKeychain(service: string): string | undefined {
  try {
    const raw = NodeChildProcess.execFileSync(
      "security",
      ["find-generic-password", "-s", service, "-w"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 },
    ).trim();
    return raw.length > 0 ? raw : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The Claude Code CLI's account record (~/.claude.json). Used for the org UUID, e-mail and plan
 * shown in Kiteport status and the provider snapshot. Contains no token that we expose.
 */
export function readClaudeCliAccount(
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly homedir?: string;
  } = {},
): ClaudeCliAccount {
  const env = options.env ?? (typeof process === "undefined" ? {} : process.env);
  const home = options.homedir ?? NodeOS.homedir();
  const configDir = env.CLAUDE_CONFIG_DIR?.trim();
  const filePath = NodePath.join(
    configDir && configDir.length > 0 ? configDir : home,
    ".claude.json",
  );
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as Record<string, unknown>;
    return parseAccountBlock(parsed.oauthAccount);
  } catch {
    return {};
  }
}

export function isCredentialExpired(
  credentials: Pick<CliOAuthCredentials, "expiresAt">,
  nowMs = Date.now(),
  skewMs = 60_000,
): boolean {
  if (credentials.expiresAt === undefined) return false;
  return credentials.expiresAt <= nowMs + skewMs;
}

/** Path of Kiteport's browser-derived OAuth credentials file (`<home>/oauth.json`, 0600). */
export function browserOAuthCredentialsPath(homeDir: string): string {
  return NodePath.join(homeDir, BROWSER_OAUTH_FILENAME);
}

function parseBrowserOAuthRecord(raw: string): BrowserOAuthRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object") return undefined;
  const root = parsed as { claudeAiOauth?: unknown; account?: unknown };
  const oauth = parseOAuthBlock(root.claudeAiOauth);
  if (oauth === undefined) return undefined;
  const account = parseAccountBlock(root.account);
  const organizationUuid = account.organizationUuid ?? oauth.organizationUuid;
  const subscriptionType = account.subscriptionType ?? oauth.subscriptionType;
  return {
    credentials: {
      ...oauth,
      ...(organizationUuid !== undefined ? { organizationUuid } : {}),
      ...(subscriptionType !== undefined ? { subscriptionType } : {}),
      source: "browser",
    },
    account: {
      ...account,
      ...(organizationUuid !== undefined ? { organizationUuid } : {}),
      ...(subscriptionType !== undefined ? { subscriptionType } : {}),
    },
  };
}

/** Read Kiteport's browser-derived OAuth credentials without touching the network. */
export function readBrowserOAuthRecord(homeDir: string): BrowserOAuthRecord | undefined {
  try {
    return parseBrowserOAuthRecord(
      NodeFS.readFileSync(browserOAuthCredentialsPath(homeDir), "utf8"),
    );
  } catch {
    return undefined;
  }
}

/** Persist browser-derived OAuth credentials atomically with 0600 permissions. */
export function writeBrowserOAuthRecord(homeDir: string, record: BrowserOAuthRecord): void {
  const path = browserOAuthCredentialsPath(homeDir);
  NodeFS.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  const credentials = record.credentials;
  const account = record.account;
  const payload = {
    version: 1,
    claudeAiOauth: {
      accessToken: credentials.accessToken,
      ...(credentials.refreshToken !== undefined ? { refreshToken: credentials.refreshToken } : {}),
      ...(credentials.expiresAt !== undefined ? { expiresAt: credentials.expiresAt } : {}),
      ...(credentials.refreshTokenExpiresAt !== undefined
        ? { refreshTokenExpiresAt: credentials.refreshTokenExpiresAt }
        : {}),
      ...(credentials.scopes !== undefined ? { scopes: credentials.scopes } : {}),
      ...(credentials.subscriptionType !== undefined
        ? { subscriptionType: credentials.subscriptionType }
        : {}),
      ...(credentials.organizationUuid !== undefined
        ? { organizationUuid: credentials.organizationUuid }
        : {}),
      ...(credentials.accountUuid !== undefined ? { accountUuid: credentials.accountUuid } : {}),
    },
    account: {
      ...(account.emailAddress !== undefined ? { emailAddress: account.emailAddress } : {}),
      ...(account.accountUuid !== undefined ? { accountUuid: account.accountUuid } : {}),
      ...(account.displayName !== undefined ? { displayName: account.displayName } : {}),
      ...(account.organizationUuid !== undefined
        ? { organizationUuid: account.organizationUuid }
        : {}),
      ...(account.organizationName !== undefined
        ? { organizationName: account.organizationName }
        : {}),
      ...(account.subscriptionType !== undefined
        ? { subscriptionType: account.subscriptionType }
        : {}),
    },
  };
  const temporary = `${path}.${process.pid}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    NodeFS.writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    NodeFS.chmodSync(temporary, 0o600);
    NodeFS.renameSync(temporary, path);
  } catch (cause) {
    try {
      NodeFS.rmSync(temporary, { force: true });
    } catch {
      // Ignore cleanup failures; rethrow the original write error.
    }
    throw cause;
  }
}

function resolveKiteportHome(env: NodeJS.ProcessEnv, home: string, explicit?: string): string {
  if (explicit !== undefined && explicit.length > 0) return explicit;
  const raw = env.KITEPORT_HOME?.trim();
  if (raw !== undefined && raw.length > 0) {
    if (raw === "~") return home;
    if (raw.startsWith("~/") || raw.startsWith("~\\")) return NodePath.join(home, raw.slice(2));
    return NodePath.resolve(raw);
  }
  return NodePath.join(home, ".kiteport");
}

function isBrowserSessionExpired(credentials: CliOAuthCredentials, nowMs: number): boolean {
  if (!isCredentialExpired(credentials, nowMs)) return false;
  const refreshable =
    credentials.refreshToken !== undefined &&
    credentials.refreshToken.length > 0 &&
    (credentials.refreshTokenExpiresAt === undefined ||
      credentials.refreshTokenExpiresAt > nowMs + 60_000);
  // Kiteport owns this grant, so an expired access token with a usable refresh token is still a
  // valid login: the next API request refreshes it. CLI credentials cannot be refreshed here
  // because the Claude Code CLI owns their rotating refresh token.
  return !refreshable;
}

/**
 * Runtime auth state, tolerant of a missing login. Precedence: env override, then a valid Claude
 * Code CLI login (keychain/file), then a valid browser-derived login (`<home>/oauth.json`), then
 * any expired login for status reporting (CLI before browser).
 */
export function readOAuthSession(
  nowMs = Date.now(),
  options: OAuthSessionOptions = {},
): {
  readonly credentials: CliOAuthCredentials | undefined;
  readonly account: ClaudeCliAccount;
  readonly expired: boolean;
  readonly organizationUuid: string | undefined;
} {
  const env = options.env ?? (typeof process === "undefined" ? {} : process.env);
  const home = options.homedir ?? NodeOS.homedir();
  const cliCredentials = readCliOAuthCredentials(options);
  const cliAccount = readClaudeCliAccount(options);
  const cliOrganizationUuid =
    cliCredentials?.source === "env"
      ? (cliCredentials.organizationUuid ?? cliAccount.organizationUuid ?? undefined)
      : (cliAccount.organizationUuid ?? cliCredentials?.organizationUuid ?? undefined);
  const cliSession =
    cliCredentials === undefined
      ? undefined
      : {
          credentials: cliCredentials,
          account: cliAccount,
          expired: isCredentialExpired(cliCredentials, nowMs),
          organizationUuid: cliOrganizationUuid,
        };

  const browserRecord = readBrowserOAuthRecord(resolveKiteportHome(env, home, options.homeDir));
  const browserSession =
    browserRecord === undefined
      ? undefined
      : {
          credentials: browserRecord.credentials,
          account: browserRecord.account,
          expired: isBrowserSessionExpired(browserRecord.credentials, nowMs),
          organizationUuid:
            browserRecord.credentials.organizationUuid ?? browserRecord.account.organizationUuid,
        };

  if (cliSession !== undefined && !cliSession.expired) return cliSession;
  if (browserSession !== undefined && !browserSession.expired) return browserSession;
  if (cliSession !== undefined) return cliSession;
  if (browserSession !== undefined) return browserSession;
  return {
    credentials: undefined,
    account: {},
    expired: true,
    organizationUuid: undefined,
  };
}

/** PKCE material and CSRF state for the browser OAuth authorization-code flow. */
export function createOAuthPkce(): {
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly state: string;
} {
  const codeVerifier = NodeCrypto.randomBytes(32).toString("base64url");
  const codeChallenge = NodeCrypto.createHash("sha256").update(codeVerifier).digest("base64url");
  const state = NodeCrypto.randomBytes(24).toString("base64url");
  return { codeVerifier, codeChallenge, state };
}

export function buildBrowserOAuthAuthorizeUrl(input: {
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly state: string;
}): string {
  const url = new URL(CLAUDE_OAUTH_AUTHORIZE_URL);
  url.searchParams.set("code", "true");
  url.searchParams.set("client_id", CLAUDE_OAUTH_CLIENT_ID);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("scope", CLAUDE_OAUTH_SCOPES.join(" "));
  url.searchParams.set("code_challenge", input.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", input.state);
  return url.toString();
}

async function postOAuthToken(
  body: Record<string, unknown>,
  options: BrowserOAuthFetchOptions,
): Promise<Record<string, unknown>> {
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  let response: Response;
  try {
    response = await fetchImpl(CLAUDE_OAUTH_TOKEN_URL, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "anthropic-beta": OAUTH_BETA,
        "user-agent": OAUTH_USER_AGENT,
      },
      body: JSON.stringify(body),
    });
  } catch (cause) {
    throw new ClaudeCloudError(
      "network",
      `Claude OAuth token request failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
  const text = await response.text().catch(() => "");
  let parsed: unknown;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
  }
  if (!response.ok) {
    const errorBody = parsed as
      | { error?: unknown; error_description?: unknown; message?: unknown }
      | undefined;
    const detail =
      typeof errorBody?.error_description === "string"
        ? errorBody.error_description
        : typeof errorBody?.error === "string"
          ? errorBody.error
          : typeof errorBody?.message === "string"
            ? errorBody.message
            : `HTTP ${response.status}`;
    const kind =
      response.status === 400 || response.status === 401 || response.status === 403
        ? "auth"
        : response.status === 429
          ? "rate_limit"
          : response.status >= 500
            ? "server"
            : "protocol";
    throw new ClaudeCloudError(
      kind,
      `Claude OAuth ${body.grant_type === "refresh_token" ? "refresh" : "token exchange"} failed: ${detail}`,
      { status: response.status },
    );
  }
  if (parsed === null || typeof parsed !== "object") {
    throw new ClaudeCloudError("protocol", "Claude OAuth token response was not JSON");
  }
  return parsed as Record<string, unknown>;
}

function recordFromTokenResponse(
  previous: BrowserOAuthRecord | undefined,
  raw: Record<string, unknown>,
  nowMs: number,
): BrowserOAuthRecord {
  const str = (value: unknown): string | undefined =>
    typeof value === "string" && value.length > 0 ? value : undefined;
  const num = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined;
  const asRecord = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined;

  const accessToken = str(raw.access_token);
  if (accessToken === undefined) {
    throw new ClaudeCloudError("protocol", "Claude OAuth token response had no access_token");
  }
  const previousCredentials = previous?.credentials;
  const previousAccount = previous?.account ?? {};
  const refreshToken = str(raw.refresh_token) ?? previousCredentials?.refreshToken;
  const expiresIn = num(raw.expires_in);
  const expiresAt =
    expiresIn !== undefined ? nowMs + expiresIn * 1000 : previousCredentials?.expiresAt;
  const refreshExpiresIn = num(raw.refresh_token_expires_in);
  const refreshExpiresAtRaw = str(raw.refresh_token_expires_at);
  const parsedRefreshExpiresAt =
    refreshExpiresAtRaw !== undefined ? Date.parse(refreshExpiresAtRaw) : undefined;
  const refreshTokenExpiresAt =
    refreshExpiresIn !== undefined
      ? nowMs + refreshExpiresIn * 1000
      : parsedRefreshExpiresAt !== undefined && Number.isFinite(parsedRefreshExpiresAt)
        ? parsedRefreshExpiresAt
        : previousCredentials?.refreshTokenExpiresAt;

  const scope = raw.scope;
  const scopes =
    typeof scope === "string" && scope.trim().length > 0
      ? scope.trim().split(/\s+/)
      : Array.isArray(scope)
        ? scope.filter((value): value is string => typeof value === "string")
        : previousCredentials?.scopes;

  const accountBlock = asRecord(raw.account);
  const organizationBlock = asRecord(raw.organization);
  const emailAddress =
    str(accountBlock?.email_address) ?? str(accountBlock?.email) ?? previousAccount.emailAddress;
  const accountUuid = str(accountBlock?.uuid) ?? previousCredentials?.accountUuid;
  const displayName = str(accountBlock?.display_name) ?? previousAccount.displayName;
  const organizationUuid =
    str(organizationBlock?.uuid) ??
    previousCredentials?.organizationUuid ??
    previousAccount.organizationUuid;
  const organizationName = str(organizationBlock?.name) ?? previousAccount.organizationName;
  const subscriptionType =
    str(raw.subscription_type) ??
    str(raw.subscriptionType) ??
    str(organizationBlock?.subscription_type) ??
    str(organizationBlock?.organization_type) ??
    previousCredentials?.subscriptionType ??
    previousAccount.subscriptionType;

  return {
    credentials: {
      accessToken,
      ...(refreshToken !== undefined ? { refreshToken } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(refreshTokenExpiresAt !== undefined ? { refreshTokenExpiresAt } : {}),
      ...(scopes !== undefined ? { scopes } : {}),
      ...(subscriptionType !== undefined ? { subscriptionType } : {}),
      ...(organizationUuid !== undefined ? { organizationUuid } : {}),
      ...(accountUuid !== undefined ? { accountUuid } : {}),
      source: "browser",
    },
    account: {
      ...(emailAddress !== undefined ? { emailAddress } : {}),
      ...(displayName !== undefined ? { displayName } : {}),
      ...(organizationUuid !== undefined ? { organizationUuid } : {}),
      ...(organizationName !== undefined ? { organizationName } : {}),
      ...(subscriptionType !== undefined ? { subscriptionType } : {}),
    },
  };
}

export interface BrowserOAuthExchangeInput {
  readonly code: string;
  readonly state: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
}

export async function exchangeBrowserOAuthCode(
  input: BrowserOAuthExchangeInput,
  options: BrowserOAuthFetchOptions = {},
): Promise<BrowserOAuthRecord> {
  const nowMs = (options.now ?? Date.now)();
  const raw = await postOAuthToken(
    {
      grant_type: "authorization_code",
      code: input.code,
      redirect_uri: input.redirectUri,
      client_id: CLAUDE_OAUTH_CLIENT_ID,
      code_verifier: input.codeVerifier,
      state: input.state,
    },
    options,
  );
  return recordFromTokenResponse(undefined, raw, nowMs);
}

export async function refreshBrowserOAuthRecord(
  record: BrowserOAuthRecord,
  options: BrowserOAuthFetchOptions = {},
): Promise<BrowserOAuthRecord> {
  const refreshToken = record.credentials.refreshToken;
  if (refreshToken === undefined || refreshToken.length === 0) {
    throw new ClaudeCloudError(
      "auth",
      "The browser Claude login cannot be refreshed. Run `kiteport login` again.",
    );
  }
  const nowMs = (options.now ?? Date.now)();
  const scopes = record.credentials.scopes;
  const raw = await postOAuthToken(
    {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: CLAUDE_OAUTH_CLIENT_ID,
      ...(scopes !== undefined && scopes.length > 0 ? { scope: scopes.join(" ") } : {}),
    },
    options,
  );
  return recordFromTokenResponse(record, raw, nowMs);
}

export interface BrowserOAuthProfile {
  readonly emailAddress?: string;
  readonly displayName?: string;
  readonly organizationUuid?: string;
  readonly organizationName?: string;
  readonly subscriptionType?: string;
}

function subscriptionTypeFromProfile(
  account: Record<string, unknown> | undefined,
  organization: Record<string, unknown> | undefined,
): string | undefined {
  const str = (value: unknown): string | undefined =>
    typeof value === "string" && value.length > 0 ? value : undefined;
  const explicit = str(organization?.subscription_type);
  if (explicit !== undefined) return explicit;
  if (account?.has_claude_max === true) {
    return str(organization?.rate_limit_tier)?.toLowerCase().includes("20x") === true
      ? "max20"
      : "max";
  }
  if (account?.has_claude_pro === true) return "pro";
  const organizationType = str(organization?.organization_type);
  if (organizationType === undefined) return undefined;
  const normalized = organizationType.toLowerCase().replace(/^claude[_-]?/, "");
  switch (normalized) {
    case "max":
    case "max5":
      return "max";
    case "max20":
      return "max20";
    case "pro":
    case "team":
    case "enterprise":
    case "free":
      return normalized;
    default:
      return organizationType;
  }
}

/** Best-effort profile lookup for e-mail/plan/org after a browser OAuth exchange. */
export async function fetchBrowserOAuthProfile(
  accessToken: string,
  options: BrowserOAuthFetchOptions = {},
): Promise<BrowserOAuthProfile | undefined> {
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  try {
    const response = await fetchImpl(CLAUDE_OAUTH_PROFILE_URL, {
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: "application/json",
        "anthropic-version": "2023-06-01",
        "anthropic-beta": OAUTH_BETA,
        "user-agent": OAUTH_USER_AGENT,
      },
    });
    if (!response.ok) return undefined;
    const body = (await response.json()) as Record<string, unknown>;
    const asRecord = (value: unknown): Record<string, unknown> | undefined =>
      value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
    const account = asRecord(body.account);
    const organization = asRecord(body.organization);
    const str = (value: unknown): string | undefined =>
      typeof value === "string" && value.length > 0 ? value : undefined;
    const emailAddress = str(account?.email) ?? str(account?.email_address);
    const displayName = str(account?.display_name) ?? str(account?.full_name);
    const organizationUuid = str(organization?.uuid);
    const organizationName = str(organization?.name);
    const subscriptionType = subscriptionTypeFromProfile(account, organization);
    return {
      ...(emailAddress !== undefined ? { emailAddress } : {}),
      ...(displayName !== undefined ? { displayName } : {}),
      ...(organizationUuid !== undefined ? { organizationUuid } : {}),
      ...(organizationName !== undefined ? { organizationName } : {}),
      ...(subscriptionType !== undefined ? { subscriptionType } : {}),
    };
  } catch {
    return undefined;
  }
}

function mergeBrowserOAuthProfile(
  record: BrowserOAuthRecord,
  profile: BrowserOAuthProfile,
): BrowserOAuthRecord {
  const emailAddress = profile.emailAddress ?? record.account.emailAddress;
  const displayName = profile.displayName ?? record.account.displayName;
  const organizationUuid =
    profile.organizationUuid ??
    record.credentials.organizationUuid ??
    record.account.organizationUuid;
  const organizationName = profile.organizationName ?? record.account.organizationName;
  const subscriptionType =
    profile.subscriptionType ??
    record.credentials.subscriptionType ??
    record.account.subscriptionType;
  return {
    credentials: {
      ...record.credentials,
      ...(organizationUuid !== undefined ? { organizationUuid } : {}),
      ...(subscriptionType !== undefined ? { subscriptionType } : {}),
    },
    account: {
      ...(emailAddress !== undefined ? { emailAddress } : {}),
      ...(displayName !== undefined ? { displayName } : {}),
      ...(organizationUuid !== undefined ? { organizationUuid } : {}),
      ...(organizationName !== undefined ? { organizationName } : {}),
      ...(subscriptionType !== undefined ? { subscriptionType } : {}),
    },
  };
}

/**
 * Complete the browser OAuth authorization-code exchange, enrich with the account profile and
 * persist the credential at `<homeDir>/oauth.json` (0600).
 */
export async function completeBrowserOAuthLogin(
  input: BrowserOAuthExchangeInput & { readonly homeDir: string },
  options: BrowserOAuthFetchOptions = {},
): Promise<BrowserOAuthRecord> {
  const exchanged = await exchangeBrowserOAuthCode(input, options);
  const profile = await fetchBrowserOAuthProfile(exchanged.credentials.accessToken, options);
  const merged = profile === undefined ? exchanged : mergeBrowserOAuthProfile(exchanged, profile);
  writeBrowserOAuthRecord(input.homeDir, merged);
  return merged;
}
