/**
 * Transport profiles: each one mimics a single real official Claude client faithfully.
 * Never mix cookies from one profile with another profile's headers.
 */

export type TransportProfileId = "ios" | "android" | "web" | "cli-oauth";
export type TransportSetting = "auto" | TransportProfileId;

export const TRANSPORT_SETTINGS: ReadonlyArray<TransportSetting> = [
  "auto",
  "ios",
  "android",
  "web",
  "cli-oauth",
];

/** From the decrypted Claude 1.261221.19 IPA (CFBundleShortVersionString / CFBundleVersion). */
export const IOS_CLIENT_VERSION = "1.261221.19";
export const IOS_CLIENT_BUILD = "50957381539";
/** Emulated device OS version reported in Anthropic-Client-OS-Version (runtime capture 2026-12-23). */
export const IOS_EMULATED_OS_VERSION = "27.2.1";
/** Real iOS 27.2.1 URLSession User-Agent captured from the running app (build, not app version). */
export const IOS_USER_AGENT = `Claude/${IOS_CLIENT_BUILD} CFNetwork/3896.200.61 Darwin/27.2.0`;
export const IOS_ACCEPT_LANGUAGE = "en-PL, pl-PL;q=0.9";
/**
 * Capability list the app sends on watch/create/presence requests in the 2026-12-23 capture.
 * It negotiates optional server rows; per-endpoint subsets are documented in docs/mobile-transport.md.
 */
export const IOS_CLIENT_CAPABILITIES =
  "artifacts_newest_first_v1,long_server_rows_v1,message_sender_v1,no_record_plans_v1,session_end_code_v1,voice_device_lock_v1";
/** From the Google Play Claude 1.261221.19 APK (versionName / versionCode). */
export const ANDROID_CLIENT_VERSION = "1.261221.19";
export const ANDROID_CLIENT_BUILD = "26122119";
/** Emulated Android API level reported in Anthropic-Client-OS-Version and the User-Agent. */
export const ANDROID_EMULATED_OS_VERSION = "36";
export const CLAUDE_MOBILE_APP_ID = "com.anthropic.claude";
export const CLAUDE_DESKTOP_APP_ID = "com.anthropic.claudefordesktop";
export const CLAUDE_CODE_CLI_VERSION = "2.1.354";
export const ANTHROPIC_API_BASE = "https://api.anthropic.com";
export const ANTHROPIC_VERSION = "2023-06-01";

export interface TransportProfile {
  readonly id: TransportProfileId;
  readonly baseUrl: string;
  readonly clientPlatform: string;
  readonly authMode: "oauth";
  readonly description: string;
  /** Headers that identify the emulated client. Authorization and anthropic-version are added by the gateway. */
  headers(input: {
    readonly deviceId: string;
    readonly clientVersion?: string | undefined;
    readonly clientBuild?: string | undefined;
    readonly osVersion?: string | undefined;
    readonly formFactor?: "phone" | "tablet" | "computer" | undefined;
    readonly timeZone?: string | undefined;
    readonly requestId?: string | undefined;
    readonly accountUuid?: string | undefined;
    readonly capabilities?: string | undefined;
    readonly acceptLanguage?: string | undefined;
  }): Record<string, string>;
  /** Browser cookies (web profile only; optional). */
  readonly cookieHeader?: string;
}

function chromeUserAgent(version = "142.0.0.0"): string {
  return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} Safari/537.36`;
}

function defaultTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

const iosProfile: TransportProfile = {
  id: "ios",
  baseUrl: ANTHROPIC_API_BASE,
  clientPlatform: "ios",
  authMode: "oauth",
  description:
    "Claude for iOS (anthropic-client-platform: ios) with the account's OAuth bearer (primary mobile-first transport)",
  headers: ({
    deviceId,
    clientVersion,
    clientBuild,
    osVersion,
    formFactor,
    timeZone,
    requestId,
    accountUuid,
    capabilities,
    acceptLanguage,
  }) => {
    const version = clientVersion ?? IOS_CLIENT_VERSION;
    const build = clientBuild ?? IOS_CLIENT_BUILD;
    // Runtime capture of the 1.261218.19 app on iOS 27.2.1 (see docs/mobile-transport.md).
    // `Anthropic-Client-Form-Factor` is absent on /v1/code/* requests (only /api experiences sent
    // it), and Content-Width/Analytics/Request-Reason/hour-cycle were absent from cloud-session
    // traffic; Form-Factor stays optional and the rest stay omitted rather than guessed.
    const zone = timeZone ?? defaultTimeZone();
    return {
      // oxlint-disable-next-line effecttsgo/crypto-random-uuid -- plain UUIDv4 request id header
      "x-client-request-id": requestId ?? globalThis.crypto.randomUUID(),
      "anthropic-client-version": version,
      "user-agent": `Claude/${build} CFNetwork/3896.200.61 Darwin/27.2.0`,
      ...(accountUuid !== undefined && accountUuid.length > 0
        ? { "x-expected-account": accountUuid }
        : {}),
      "anthropic-client-timezone": zone,
      "anthropic-client-app": CLAUDE_MOBILE_APP_ID,
      "anthropic-device-id": deviceId,
      "anthropic-client-build": build,
      "accept-language": acceptLanguage ?? IOS_ACCEPT_LANGUAGE,
      "anthropic-client-capabilities": capabilities ?? IOS_CLIENT_CAPABILITIES,
      "anthropic-client-os-version": osVersion ?? IOS_EMULATED_OS_VERSION,
      ...(formFactor !== undefined ? { "anthropic-client-form-factor": formFactor } : {}),
      "anthropic-client-platform": "ios",
    };
  },
};

const androidProfile: TransportProfile = {
  id: "android",
  baseUrl: ANTHROPIC_API_BASE,
  clientPlatform: "android",
  authMode: "oauth",
  description:
    "Claude for Android (anthropic-client-platform: android) with the account's OAuth bearer",
  headers: ({ deviceId, clientVersion, clientBuild, osVersion, formFactor, timeZone }) => {
    const version = clientVersion ?? ANDROID_CLIENT_VERSION;
    const os = osVersion ?? ANDROID_EMULATED_OS_VERSION;
    // Derived from the Claude 1.261221.19 Android APK (docs/mobile-transport.md): OS-Version is the
    // API level, Build is the versionCode, and only PC/ARC adds `large-device`; dynamic headers are
    // documented but omitted.
    const largeDevice = formFactor === "computer" ? "large-device " : "";
    return {
      "anthropic-client-platform": "android",
      "anthropic-client-app": CLAUDE_MOBILE_APP_ID,
      "anthropic-client-version": version,
      "anthropic-client-build": clientBuild ?? ANDROID_CLIENT_BUILD,
      "anthropic-client-os-version": os,
      "anthropic-device-id": deviceId,
      "anthropic-client-timezone": timeZone ?? defaultTimeZone(),
      "user-agent": `Claude ${CLAUDE_MOBILE_APP_ID}/${version} (Android ${os}) ${largeDevice}Claude/${version}`,
      "accept-language": "en-US",
    };
  },
};

const webProfile: TransportProfile = {
  id: "web",
  baseUrl: ANTHROPIC_API_BASE,
  clientPlatform: "web_claude_ai",
  authMode: "oauth",
  description: "claude.ai/code web client headers (anthropic-client-platform: web_claude_ai)",
  headers: () => ({
    "anthropic-client-platform": "web_claude_ai",
    "user-agent": chromeUserAgent(),
    accept: "application/json",
    "accept-language": "en-US,en;q=0.9",
    origin: "https://claude.ai",
    referer: "https://claude.ai/",
  }),
};

const cliOAuthProfile: TransportProfile = {
  id: "cli-oauth",
  baseUrl: ANTHROPIC_API_BASE,
  clientPlatform: "web_claude_ai",
  authMode: "oauth",
  description: "Claude Code CLI OAuth login spoken directly against api.anthropic.com",
  headers: () => ({
    "anthropic-client-platform": "web_claude_ai",
    "user-agent": `claude-cli/${CLAUDE_CODE_CLI_VERSION} (external, cli)`,
    accept: "application/json",
  }),
};

const PROFILES: Record<TransportProfileId, TransportProfile> = {
  ios: iosProfile,
  android: androidProfile,
  web: webProfile,
  "cli-oauth": cliOAuthProfile,
};

export function parseTransportSetting(raw: string | undefined): TransportSetting {
  const value = (raw ?? "").trim().toLowerCase();
  return (TRANSPORT_SETTINGS as ReadonlyArray<string>).includes(value)
    ? (value as TransportSetting)
    : "auto";
}

/**
 * Resolve `auto` (or a pinned profile) to a concrete profile.
 * `auto` picks the mobile profile (iOS) because the official mobile app is a first-class cloud
 * session client and reaches api.anthropic.com without claude.ai's Cloudflare wall. It falls back
 * to `web` when the caller reports the mobile profile is unavailable.
 */
export function resolveTransportProfile(
  setting: TransportSetting | string | undefined,
  options: { readonly mobileAvailable?: boolean; readonly hasOAuth?: boolean } = {},
): TransportProfile {
  const parsed = parseTransportSetting(typeof setting === "string" ? setting : undefined);
  if (parsed !== "auto") return PROFILES[parsed];
  if (options.mobileAvailable !== false) return PROFILES.ios;
  if (options.hasOAuth === false) return PROFILES.web;
  return PROFILES["cli-oauth"];
}

export function transportProfile(id: TransportProfileId): TransportProfile {
  return PROFILES[id];
}

/** Relative header order observed on captured iOS /v1/code/* requests (telemetry headers omitted). */
const IOS_HEADER_ORDER: ReadonlyArray<string> = [
  "x-client-request-id",
  "anthropic-client-version",
  "user-agent",
  "cookie",
  "anthropic-client-os-version",
  "x-expected-account",
  "anthropic-client-timezone",
  "anthropic-client-app",
  "anthropic-beta",
  "anthropic-device-id",
  "anthropic-client-build",
  "accept-language",
  "anthropic-version",
  "x-organization-uuid",
  "anthropic-client-capabilities",
  "authorization",
  "accept",
  "content-type",
  "anthropic-client-platform",
  "accept-encoding",
];

function orderHeaders(
  headers: Record<string, string>,
  order: ReadonlyArray<string>,
): Record<string, string> {
  const rank = new Map(order.map((name, index) => [name, index]));
  return Object.fromEntries(
    Object.entries(headers).toSorted(
      ([left], [right]) => (rank.get(left) ?? order.length) - (rank.get(right) ?? order.length),
    ),
  );
}

/** Headers every request carries after profile + auth are applied. */
export function buildRequestHeaders(input: {
  readonly profile: TransportProfile;
  readonly deviceId: string;
  readonly token?: string;
  readonly organizationUuid?: string;
  readonly accountUuid?: string;
  readonly clientVersion?: string;
  readonly clientBuild?: string;
  readonly osVersion?: string;
  readonly formFactor?: "phone" | "tablet" | "computer";
  readonly timeZone?: string;
  readonly requestId?: string;
  readonly capabilities?: string;
  readonly acceptLanguage?: string;
  readonly cookieHeader?: string;
  readonly beta?: string;
  readonly extra?: Record<string, string>;
}): Record<string, string> {
  const headers: Record<string, string> = {
    ...input.profile.headers({
      deviceId: input.deviceId,
      ...(input.clientVersion !== undefined ? { clientVersion: input.clientVersion } : {}),
      ...(input.clientBuild !== undefined ? { clientBuild: input.clientBuild } : {}),
      ...(input.osVersion !== undefined ? { osVersion: input.osVersion } : {}),
      ...(input.formFactor !== undefined ? { formFactor: input.formFactor } : {}),
      ...(input.timeZone !== undefined ? { timeZone: input.timeZone } : {}),
      ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
      ...(input.accountUuid !== undefined ? { accountUuid: input.accountUuid } : {}),
      ...(input.capabilities !== undefined ? { capabilities: input.capabilities } : {}),
      ...(input.acceptLanguage !== undefined ? { acceptLanguage: input.acceptLanguage } : {}),
    }),
    "anthropic-version": ANTHROPIC_VERSION,
  };
  if (input.token !== undefined && input.token.length > 0) {
    headers.authorization = `Bearer ${input.token}`;
  }
  if (input.organizationUuid !== undefined && input.organizationUuid.length > 0) {
    headers["x-organization-uuid"] = input.organizationUuid;
  }
  const cookie = input.cookieHeader ?? input.profile.cookieHeader;
  if (cookie !== undefined && cookie.length > 0) headers.cookie = cookie;
  if (input.beta !== undefined && input.beta.length > 0) headers["anthropic-beta"] = input.beta;
  for (const [key, value] of Object.entries(input.extra ?? {})) headers[key.toLowerCase()] = value;
  return input.profile.id === "ios" ? orderHeaders(headers, IOS_HEADER_ORDER) : headers;
}

/** Beta flags observed for each endpoint. */
export const BETA = {
  environments: "environments-2025-11-01",
  ccrByoc: "ccr-byoc-2025-07-29",
} as const;
