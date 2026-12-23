// oxlint-disable effecttsgo/global-date, effecttsgo/global-timers, effecttsgo/node-builtin-import -- plain async Playwright login flow polls in short waits
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import {
  buildBrowserOAuthAuthorizeUrl,
  completeBrowserOAuthLogin,
  createOAuthPkce,
} from "@kiteport/claude-cloud";

// Playwright needs its files on disk; createRequire also resolves it from a Node SEA executable.
const requirePlaywright = NodeModule.createRequire(import.meta.url);

export interface BrowserLoginOptions {
  readonly profileDir: string;
  /** Kiteport home for `<home>/oauth.json`; defaults to the profile directory's parent. */
  readonly homeDir?: string;
  readonly claudeUrl?: string;
  readonly headless?: boolean;
  readonly channel?: string;
  readonly timeoutMs?: number;
  readonly oauthTimeoutMs?: number;
  readonly pollMs?: number;
  readonly onPrompt?: (message: string) => void;
  readonly fetch?: typeof fetch;
}

export interface BrowserLoginResult {
  readonly opened: boolean;
  readonly loginDetected: boolean;
  readonly profileDir: string;
  readonly error?: string;
  readonly oauthSaved?: boolean;
  readonly oauthError?: string;
}

const CLAUDE_URL = "https://claude.ai/code";

async function hasClaudeSessionCookie(context: {
  cookies(url?: string): Promise<Array<{ name: string; value: string }>>;
}): Promise<boolean> {
  try {
    const cookies = await context.cookies("https://claude.ai");
    return cookies.some((cookie) => cookie.name === "sessionKey" && cookie.value.length > 0);
  } catch {
    return false;
  }
}

interface CallbackServer {
  readonly redirectUri: string;
  readonly callbackUrl: () => string | undefined;
  readonly close: () => Promise<void>;
}

async function startCallbackServer(): Promise<CallbackServer> {
  let captured: string | undefined;
  const server = NodeHttp.createServer((request, response) => {
    const raw = request.url ?? "/";
    const url = new URL(raw, "http://127.0.0.1");
    if (url.pathname === "/callback") {
      captured = `http://127.0.0.1${raw}`;
      response.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end(
        '<!doctype html><meta charset="utf-8"><title>Kiteport</title>' +
          '<body style="font-family:system-ui;padding:2rem"><h1>Kiteport</h1>' +
          "<p>Claude authorization received. You can close this window.</p></body>",
      );
      return;
    }
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("Not found");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    redirectUri: `http://127.0.0.1:${port}/callback`,
    callbackUrl: () => captured,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

interface OAuthCallbackParams {
  readonly code?: string;
  readonly state?: string;
  readonly error?: string;
  readonly errorDescription?: string;
}

function parseCallbackUrl(raw: string): OAuthCallbackParams {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return {};
  }
  const params = new URLSearchParams(url.search);
  const hash = url.hash.startsWith("#") ? url.hash.slice(1) : url.hash;
  if (hash.length > 0) {
    if (hash.includes("=")) {
      for (const [key, value] of new URLSearchParams(hash)) {
        if (!params.has(key)) params.set(key, value);
      }
    } else if (params.has("code") && !params.has("state")) {
      params.set("state", hash);
    }
  }
  const code = params.get("code") ?? undefined;
  const state = params.get("state") ?? undefined;
  const error = params.get("error") ?? undefined;
  const errorDescription = params.get("error_description") ?? undefined;
  return {
    ...(code !== undefined && code.length > 0 ? { code } : {}),
    ...(state !== undefined && state.length > 0 ? { state } : {}),
    ...(error !== undefined && error.length > 0 ? { error } : {}),
    ...(errorDescription !== undefined && errorDescription.length > 0 ? { errorDescription } : {}),
  };
}

async function clickAuthorizeButton(page: import("playwright-core").Page): Promise<boolean> {
  const buttons = page.locator("button");
  const count = Math.min(await buttons.count().catch(() => 0), 20);
  for (let index = 0; index < count; index += 1) {
    const button = buttons.nth(index);
    const text = (await button.innerText({ timeout: 300 }).catch(() => "")).trim();
    if (!/authorize|allow access|approve/i.test(text)) continue;
    if (!(await button.isVisible().catch(() => false))) continue;
    await button.click({ timeout: 1_500 }).catch(() => undefined);
    return true;
  }
  return false;
}

async function authorizeBrowserOAuth(
  page: import("playwright-core").Page,
  options: {
    readonly homeDir: string;
    readonly timeoutMs: number;
    readonly pollMs: number;
    readonly onPrompt?: (message: string) => void;
    readonly fetch?: typeof fetch;
  },
): Promise<{ readonly saved: boolean; readonly error?: string }> {
  const callback = await startCallbackServer();
  try {
    const { codeVerifier, codeChallenge, state } = createOAuthPkce();
    const authorizeUrl = buildBrowserOAuthAuthorizeUrl({
      redirectUri: callback.redirectUri,
      codeChallenge,
      state,
    });
    options.onPrompt?.("Approve Kiteport's Claude API access in the browser window if prompted.");
    await page
      .goto(authorizeUrl, { waitUntil: "domcontentloaded", timeout: 60_000 })
      .catch(() => undefined);

    const deadline = Date.now() + options.timeoutMs;
    let lastClickAt = 0;
    while (Date.now() < deadline) {
      if (page.isClosed()) {
        return {
          saved: false,
          error: "The browser window closed before Claude API authorization completed.",
        };
      }
      let currentPageUrl: string | undefined;
      try {
        currentPageUrl = page.isClosed() ? undefined : page.url();
      } catch {
        currentPageUrl = undefined;
      }
      const candidates = [callback.callbackUrl(), currentPageUrl].filter(
        (value): value is string => value !== undefined,
      );
      for (const raw of candidates) {
        const parsed = parseCallbackUrl(raw);
        if (parsed.error !== undefined) {
          return {
            saved: false,
            error: `Claude authorization failed: ${parsed.errorDescription ?? parsed.error}`,
          };
        }
        if (parsed.code !== undefined && parsed.state !== undefined) {
          if (parsed.state !== state) {
            return { saved: false, error: "Claude authorization returned an unexpected state." };
          }
          try {
            await completeBrowserOAuthLogin(
              {
                homeDir: options.homeDir,
                code: parsed.code,
                state: parsed.state,
                codeVerifier,
                redirectUri: callback.redirectUri,
              },
              options.fetch !== undefined ? { fetch: options.fetch } : {},
            );
            return { saved: true };
          } catch (cause) {
            return {
              saved: false,
              error: cause instanceof Error ? cause.message : String(cause),
            };
          }
        }
      }
      if (Date.now() - lastClickAt >= 1_000) {
        lastClickAt = Date.now();
        await clickAuthorizeButton(page).catch(() => false);
      }
      await new Promise((resolve) => setTimeout(resolve, options.pollMs));
    }
    return {
      saved: false,
      error:
        "Timed out waiting for Claude API authorization. Run `kiteport login` again and approve access in the browser window.",
    };
  } finally {
    await callback.close().catch(() => undefined);
  }
}

/**
 * Open claude.ai/code in Kiteport's persistent browser profile so the user can sign in once, then
 * complete the Claude Code OAuth authorization-code flow (PKCE) in the same browser session and
 * save the resulting bearer/refresh tokens to `<homeDir>/oauth.json` (0600).
 */
export async function runBrowserLogin(options: BrowserLoginOptions): Promise<BrowserLoginResult> {
  NodeFS.mkdirSync(options.profileDir, { recursive: true, mode: 0o700 });
  let chromium: typeof import("playwright-core").chromium;
  try {
    ({ chromium } = requirePlaywright("playwright-core") as typeof import("playwright-core"));
  } catch (cause) {
    return {
      opened: false,
      loginDetected: false,
      profileDir: options.profileDir,
      error: `playwright-core is not available: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }

  const preferredChannel = options.channel ?? process.env.KITEPORT_BROWSER_CHANNEL?.trim();
  const launchAttempts: Array<{ channel?: string; executablePath?: string }> = [];
  if (preferredChannel !== undefined && preferredChannel.length > 0) {
    launchAttempts.push({ channel: preferredChannel });
  }
  launchAttempts.push({ channel: "chrome" }, {});
  // A Chromium installed by T3's tooling also works when no branded browser is available.
  const bundledChromium = process.env.KITEPORT_CHROMIUM_PATH?.trim();
  if (bundledChromium !== undefined && bundledChromium.length > 0) {
    launchAttempts.push({ executablePath: bundledChromium });
  }

  let context: import("playwright-core").BrowserContext | undefined;
  let lastError = "";
  for (const attempt of launchAttempts) {
    try {
      context = await chromium.launchPersistentContext(options.profileDir, {
        headless: options.headless ?? false,
        viewport: { width: 1280, height: 900 },
        ...(attempt.channel !== undefined ? { channel: attempt.channel } : {}),
        ...(attempt.executablePath !== undefined ? { executablePath: attempt.executablePath } : {}),
        args: ["--no-first-run", "--no-default-browser-check"],
      });
      break;
    } catch (cause) {
      lastError = cause instanceof Error ? cause.message : String(cause);
    }
  }
  if (context === undefined) {
    return {
      opened: false,
      loginDetected: false,
      profileDir: options.profileDir,
      error: `Could not launch a browser for the claude.ai login (${lastError}). Set KITEPORT_BROWSER_CHANNEL=chrome or install Chrome, then run \`kiteport login\`.`,
    };
  }

  const timeoutMs = options.timeoutMs ?? 10 * 60_000;
  const oauthTimeoutMs = options.oauthTimeoutMs ?? 2 * 60_000;
  const pollMs = options.pollMs ?? 1_000;
  try {
    const pages = context.pages();
    const page = pages[0] ?? (await context.newPage());
    await page
      .goto(options.claudeUrl ?? CLAUDE_URL, { waitUntil: "domcontentloaded", timeout: 60_000 })
      .catch(() => undefined);
    options.onPrompt?.(
      `Sign in to claude.ai in the browser window that just opened (${options.claudeUrl ?? CLAUDE_URL}).\n` +
        "The persistent profile keeps you signed in, so this is a one-time step. Leave the window open until Kiteport continues.",
    );

    const deadline = Date.now() + timeoutMs;
    let loginDetected = false;
    let closed = false;
    context.on("close", () => {
      closed = true;
    });
    while (Date.now() < deadline && !closed) {
      if (await hasClaudeSessionCookie(context)) {
        // Give the page a moment to settle the login redirect before continuing.
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        loginDetected = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    if (!loginDetected) {
      return { opened: true, loginDetected: false, profileDir: options.profileDir };
    }
    const oauth = await authorizeBrowserOAuth(page, {
      homeDir: options.homeDir ?? NodePath.dirname(options.profileDir),
      timeoutMs: oauthTimeoutMs,
      pollMs: Math.min(pollMs, 500),
      ...(options.onPrompt !== undefined ? { onPrompt: options.onPrompt } : {}),
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    });
    return {
      opened: true,
      loginDetected: true,
      profileDir: options.profileDir,
      oauthSaved: oauth.saved,
      ...(oauth.error !== undefined ? { oauthError: oauth.error } : {}),
    };
  } finally {
    await context.close().catch(() => undefined);
  }
}
