// oxlint-disable effecttsgo/global-date, effecttsgo/global-timers, effecttsgo/node-builtin-import -- plain async Playwright login flow polls in one-second waits
import * as NodeFS from "node:fs";

export interface BrowserLoginOptions {
  readonly profileDir: string;
  readonly claudeUrl?: string;
  readonly headless?: boolean;
  readonly channel?: string;
  readonly timeoutMs?: number;
  readonly pollMs?: number;
  readonly onPrompt?: (message: string) => void;
}

export interface BrowserLoginResult {
  readonly opened: boolean;
  readonly loginDetected: boolean;
  readonly profileDir: string;
  readonly error?: string;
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

/**
 * Open claude.ai/code in Kiteport's persistent browser profile so the user can sign in once.
 * The profile (cookies, Cloudflare clearance) stays at `profileDir` with 0700 permissions.
 */
export async function runBrowserLogin(options: BrowserLoginOptions): Promise<BrowserLoginResult> {
  NodeFS.mkdirSync(options.profileDir, { recursive: true, mode: 0o700 });
  let chromium: typeof import("playwright-core").chromium;
  try {
    ({ chromium } = await import("playwright-core"));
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
        // Give the page a moment to settle the login redirect before closing.
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        loginDetected = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    return { opened: true, loginDetected, profileDir: options.profileDir };
  } finally {
    await context.close().catch(() => undefined);
  }
}
