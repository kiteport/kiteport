// oxlint-disable t3code/no-real-time-wait-in-tests, effecttsgo/global-timers, unicorn/no-useless-fallback-in-spread -- small async unit tests for a plain async client
import { describe, expect, it } from "vite-plus/test";

import { ClaudeCloudError } from "../src/errors.ts";
import { ClaudeCloudGateway } from "../src/gateway.ts";
import { transportProfile } from "../src/transport.ts";

function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
}

function makeGateway(overrides: Partial<ConstructorParameters<typeof ClaudeCloudGateway>[0]> = {}) {
  const sleeps: number[] = [];
  const gateway = new ClaudeCloudGateway({
    profile: transportProfile("ios"),
    deviceId: "device-1",
    auth: async () => ({
      token: "test-token",
      organizationUuid: "org-1",
      accountUuid: "account-1",
    }),
    minSpacingMs: 0,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0,
    ...overrides,
  });
  return { gateway, sleeps };
}

describe("ClaudeCloudGateway", () => {
  it("single-flights identical GETs", async () => {
    let calls = 0;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gateway = makeGateway({
      fetch: (async () => {
        calls += 1;
        await gate;
        return jsonResponse({ ok: true });
      }) as typeof fetch,
    }).gateway;

    const first = gateway.request({ method: "GET", path: "/v1/thing", label: "test" });
    const second = gateway.request({ method: "GET", path: "/v1/thing", label: "test" });
    release?.();
    const [a, b] = await Promise.all([first, second]);
    expect(calls).toBe(1);
    expect(a.body).toEqual({ ok: true });
    expect(b.body).toEqual({ ok: true });
    expect(gateway.stats().total).toBe(1);
  });

  it("serves GETs from TTL cache and refetches after expiry", async () => {
    let now = 1_000;
    let calls = 0;
    const gateway = makeGateway({
      now: () => now,
      fetch: (async () => {
        calls += 1;
        return jsonResponse({ call: calls });
      }) as typeof fetch,
    }).gateway;

    const first = await gateway.request<{ call: number }>({
      method: "GET",
      path: "/v1/envs",
      label: "environments.list",
      cacheTtlMs: 60_000,
    });
    expect(first.body.call).toBe(1);
    now += 30_000;
    const second = await gateway.request<{ call: number }>({
      method: "GET",
      path: "/v1/envs",
      label: "environments.list",
      cacheTtlMs: 60_000,
    });
    expect(second.body.call).toBe(1);
    expect(second.fromCache).toBe(true);
    now += 31_000;
    const third = await gateway.request<{ call: number }>({
      method: "GET",
      path: "/v1/envs",
      label: "environments.list",
      cacheTtlMs: 60_000,
    });
    expect(third.body.call).toBe(2);
    expect(calls).toBe(2);
    expect(gateway.stats().cached).toBe(1);
  });

  it("honours Retry-After on 429 and retries", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const gateway = makeGateway({
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      fetch: (async () => {
        calls += 1;
        if (calls === 1) {
          return jsonResponse(
            { error: { type: "rate_limit_error", message: "slow down" } },
            { status: 429, headers: { "retry-after": "2" } },
          );
        }
        return jsonResponse({ ok: true });
      }) as typeof fetch,
    }).gateway;

    const response = await gateway.request({ method: "GET", path: "/v1/x", label: "test" });
    expect(response.body).toEqual({ ok: true });
    expect(calls).toBe(2);
    expect(sleeps).toContain(2_000);
    expect(gateway.stats().errors).toBe(1);
  });

  it("gives up after the retry budget and surfaces the error", async () => {
    let calls = 0;
    const gateway = makeGateway({
      maxRetries: 2,
      sleep: async () => {},
      fetch: (async () => {
        calls += 1;
        return jsonResponse({ error: { type: "api_error", message: "boom" } }, { status: 503 });
      }) as typeof fetch,
    }).gateway;

    await expect(
      gateway.request({ method: "GET", path: "/v1/x", label: "test" }),
    ).rejects.toMatchObject({ kind: "server", status: 503 });
    expect(calls).toBe(3);
  });

  it("does not retry POSTs unless asked", async () => {
    let calls = 0;
    const gateway = makeGateway({
      sleep: async () => {},
      fetch: (async () => {
        calls += 1;
        return jsonResponse({ error: { type: "api_error" } }, { status: 500 });
      }) as typeof fetch,
    }).gateway;

    await expect(
      gateway.request({ method: "POST", path: "/v1/x", label: "test", body: {} }),
    ).rejects.toBeInstanceOf(ClaudeCloudError);
    expect(calls).toBe(1);

    calls = 0;
    await expect(
      gateway.request({ method: "POST", path: "/v1/x", label: "test", body: {}, retryPost: true }),
    ).rejects.toBeInstanceOf(ClaudeCloudError);
    expect(calls).toBe(4);
  });

  it("caps concurrency", async () => {
    let active = 0;
    let peak = 0;
    const gateway = makeGateway({
      maxConcurrent: 2,
      fetch: (async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return jsonResponse({ ok: true });
      }) as typeof fetch,
    }).gateway;

    await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        gateway.request({ method: "GET", path: `/v1/x/${index}`, label: "test" }),
      ),
    );
    expect(peak).toBe(2);
  });

  it("pauses all requests until resumed, unless ignorePause is set", async () => {
    let calls = 0;
    const gateway = makeGateway({
      fetch: (async () => {
        calls += 1;
        return jsonResponse({ ok: true });
      }) as typeof fetch,
    }).gateway;
    gateway.pause();
    let settled = false;
    const pending = gateway
      .request({ method: "GET", path: "/v1/paused", label: "test" })
      .then((response) => {
        settled = true;
        return response;
      });
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(settled).toBe(false);
    expect(calls).toBe(0);
    await gateway.request({ method: "GET", path: "/v1/now", label: "test", ignorePause: true });
    expect(calls).toBe(1);
    gateway.resume();
    await pending;
    expect(calls).toBe(2);
  });

  it("holds a stream open request at the pause gate until resumed", async () => {
    let calls = 0;
    const gateway = makeGateway({
      fetch: (async () => {
        calls += 1;
        return new Response(":keepalive\n\n", {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }) as typeof fetch,
    }).gateway;

    gateway.pause();
    let settled = false;
    const pending = gateway
      .openStream("/v1/code/sessions/watch", { label: "sessions.watch" })
      .then((response) => {
        settled = true;
        return response;
      });
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(settled).toBe(false);
    expect(calls).toBe(0);

    gateway.resume();
    const response = await pending;
    expect(settled).toBe(true);
    expect(calls).toBe(1);
    expect(response.status).toBe(200);
  });

  it("ends an open stream that sends nothing when its caller aborts", async () => {
    const { gateway } = makeGateway({
      fetch: (async (_input, init) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start: (controller) => {
              init?.signal?.addEventListener("abort", () =>
                controller.error(new DOMException("aborted", "AbortError")),
              );
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        )) as typeof fetch,
    });
    const abort = new AbortController();
    const response = await gateway.openStream("/v1/code/sessions/cse_1/events/stream", {
      label: "events.stream",
      signal: abort.signal,
    });
    const read = response.body!.getReader().read();
    abort.abort();
    await expect(read).rejects.toThrow("aborted");
  });

  it("pauses retries at the pause gate too", async () => {
    let calls = 0;
    let gateway: ClaudeCloudGateway;
    const options = makeGateway({
      sleep: async () => {
        gateway.pause();
      },
      fetch: (async () => {
        calls += 1;
        if (calls === 1) {
          return jsonResponse({ error: { type: "api_error", message: "boom" } }, { status: 503 });
        }
        return jsonResponse({ ok: true });
      }) as typeof fetch,
    });
    gateway = options.gateway;

    let settled = false;
    const pending = gateway
      .request({ method: "GET", path: "/v1/retry", label: "test" })
      .then((response) => {
        settled = true;
        return response;
      });
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(calls).toBe(1);
    expect(settled).toBe(false);

    gateway.resume();
    const response = await pending;
    expect(settled).toBe(true);
    expect(calls).toBe(2);
    expect(response.body).toEqual({ ok: true });
  });

  it("sends profile headers plus auth on every request", async () => {
    let seen: Headers | undefined;
    let url = "";
    const gateway = makeGateway({
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        seen = new Headers(init?.headers);
        url = String(input);
        return jsonResponse({ ok: true });
      }) as typeof fetch,
    }).gateway;
    await gateway.request({
      method: "GET",
      path: "/v1/code/sessions",
      query: { statuses: "active", limit: 100, cursor: undefined },
      label: "sessions.list",
    });
    expect(seen?.get("authorization")).toBe("Bearer test-token");
    expect(seen?.get("anthropic-client-platform")).toBe("ios");
    expect(seen?.get("x-organization-uuid")).toBe("org-1");
    expect(seen?.get("x-expected-account")).toBe("account-1");
    expect(seen?.get("x-client-request-id")).toMatch(/^[0-9a-f-]{36}$/);
    expect(seen?.get("anthropic-client-capabilities")).toContain("session_end_code_v1");
    expect(seen?.get("user-agent")).toBe("Claude/51494958882 CFNetwork/3896.200.61 Darwin/27.2.0");
    expect(url).toBe("https://api.anthropic.com/v1/code/sessions?statuses=active&limit=100");
  });
});
