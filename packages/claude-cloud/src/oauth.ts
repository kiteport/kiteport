// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, t3code/no-global-process-runtime -- OS keychain/credential reader runs outside Effect
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export interface CliOAuthCredentials {
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly expiresAt?: number;
  readonly scopes?: ReadonlyArray<string>;
  readonly subscriptionType?: string;
  readonly organizationUuid?: string;
  readonly accountUuid?: string;
  readonly source: "keychain" | "file" | "env";
}

export interface ClaudeCliAccount {
  readonly emailAddress?: string;
  readonly organizationUuid?: string;
  readonly organizationName?: string;
  readonly subscriptionType?: string;
  readonly displayName?: string;
}

const KEYCHAIN_SERVICE = "Claude Code-credentials";

function parseCredentialJson(raw: string): Omit<CliOAuthCredentials, "source"> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object") return undefined;
  const oauth = (parsed as { claudeAiOauth?: unknown }).claudeAiOauth;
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

/**
 * Read the Claude Code CLI's own OAuth login. On macOS that is the login keychain item; elsewhere
 * (or with a custom CLAUDE_CONFIG_DIR) the credentials file. The token is never logged.
 */
export function readCliOAuthCredentials(
  options: {
    readonly platform?: NodeJS.Platform;
    readonly env?: NodeJS.ProcessEnv;
    readonly homedir?: string;
    readonly readKeychain?: (service: string) => string | undefined;
  } = {},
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
    const account =
      parsed.oauthAccount !== null && typeof parsed.oauthAccount === "object"
        ? (parsed.oauthAccount as Record<string, unknown>)
        : undefined;
    if (account === undefined) return {};
    const str = (key: string): string | undefined =>
      typeof account[key] === "string" && (account[key] as string).length > 0
        ? (account[key] as string)
        : undefined;
    return {
      ...(str("emailAddress") !== undefined ? { emailAddress: str("emailAddress")! } : {}),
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

/** Runtime auth state for the CLI OAuth provider; tolerant of a missing login. */
export function readOAuthSession(
  nowMs = Date.now(),
  options: {
    readonly platform?: NodeJS.Platform;
    readonly env?: NodeJS.ProcessEnv;
    readonly homedir?: string;
    readonly readKeychain?: (service: string) => string | undefined;
  } = {},
): {
  readonly credentials: CliOAuthCredentials | undefined;
  readonly account: ClaudeCliAccount;
  readonly expired: boolean;
  readonly organizationUuid: string | undefined;
} {
  const credentials = readCliOAuthCredentials(options);
  const account = readClaudeCliAccount(options);
  const organizationUuid =
    credentials?.source === "env"
      ? (credentials.organizationUuid ?? account.organizationUuid ?? undefined)
      : (account.organizationUuid ?? credentials?.organizationUuid ?? undefined);
  return {
    credentials,
    account,
    expired: credentials === undefined ? true : isCredentialExpired(credentials, nowMs),
    organizationUuid,
  };
}
