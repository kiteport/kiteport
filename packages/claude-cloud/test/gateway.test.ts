// oxlint-disable t3code/no-real-time-wait-in-tests, effecttsgo/global-timers, unicorn/no-useless-fallback-in-spread -- small async unit tests for a plain async client
import { describe, expect, it, vi } from "vite-plus/test";

import { ClaudeCloudError } from "../src/errors.ts";
import { ClaudeCloudGateway, STREAM_CONNECT_TIMEOUT_MS } from "../src/gateway.ts";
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

/** Headers and half a JSON body, then nothing until the request is aborted, like real `fetch`. */
function stalledResponse(signal: AbortSignal | null | undefined, init: ResponseInit = {}) {
  return new Response(
    new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(new TextEncoder().encode('{"data": ['));
        signal?.addEventListener("abort", () => controller.error(signal.reason));
      },
    }),
    init,
  );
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

  it("fails and logs a stream request that gets no response headers", async () => {
    vi.useFakeTimers();
    try {
      const { gateway } = makeGateway({
        fetch: ((_input, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          })) as typeof fetch,
      });
      let failure: unknown;
      gateway
        .openStream("/v1/code/sessions/cse_1/events/stream", { label: "events.stream" })
        .catch((error: unknown) => {
          failure = error;
        });
      await vi.advanceTimersByTimeAsync(STREAM_CONNECT_TIMEOUT_MS - 1);
      expect(failure).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(failure).toMatchObject({ kind: "network", retryable: true });
      expect(gateway.recentRequests()).toMatchObject([
        { label: "events.stream", status: 0, error: "network" },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never cuts a stream that opened", async () => {
    vi.useFakeTimers();
    try {
      let feed: ReadableStreamDefaultController<Uint8Array> | undefined;
      let signal: AbortSignal | null | undefined;
      const { gateway } = makeGateway({
        fetch: (async (_input, init) => {
          signal = init?.signal;
          return new Response(
            new ReadableStream<Uint8Array>({
              start: (controller) => {
                feed = controller;
                signal?.addEventListener("abort", () => controller.error(signal?.reason));
              },
            }),
          );
        }) as typeof fetch,
      });
      const response = await gateway.openStream("/v1/code/sessions/cse_1/events/stream", {
        label: "events.stream",
      });
      await vi.advanceTimersByTimeAsync(48 * 60 * 60 * 1000);
      expect(signal?.aborted).toBe(false);
      feed?.enqueue(new TextEncoder().encode(":keepalive\n\n"));
      feed?.close();
      expect(await response.text()).toBe(":keepalive\n\n");
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails a request whose body stalls within the timeout and frees its slot", async () => {
    vi.useFakeTimers();
    try {
      const paths: string[] = [];
      const { gateway } = makeGateway({
        maxConcurrent: 1,
        timeoutMs: 30_000,
        fetch: (async (input, init) => {
          const path = new URL(String(input)).pathname;
          paths.push(path);
          return path === "/v1/stalled"
            ? stalledResponse(init?.signal)
            : jsonResponse({ ok: true });
        }) as typeof fetch,
      });
      let failure: unknown;
      gateway
        .request({ method: "GET", path: "/v1/stalled", label: "events.list" })
        .catch((error: unknown) => {
          failure = error;
        });
      const next = gateway.request({ method: "GET", path: "/v1/next", label: "test" });
      await vi.advanceTimersByTimeAsync(29_999);
      expect(failure).toBeUndefined();
      expect(paths).toEqual(["/v1/stalled"]);
      await vi.advanceTimersByTimeAsync(1);
      expect(failure).toBeInstanceOf(ClaudeCloudError);
      expect(gateway.recentRequests()).toMatchObject([
        { path: "/v1/stalled", status: 0, durationMs: 30_000 },
        { path: "/v1/next", status: 200 },
      ]);
      expect((await next).body).toEqual({ ok: true });
      expect(paths).toEqual(["/v1/stalled", "/v1/next"]);
      expect(gateway.stats()).toMatchObject({ total: 2, errors: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails a rejected stream whose error body stalls, keeping its status and Retry-After", async () => {
    vi.useFakeTimers();
    try {
      const { gateway } = makeGateway({
        fetch: (async (_input, init) =>
          stalledResponse(init?.signal, {
            status: 429,
            headers: { "retry-after": "7" },
          })) as typeof fetch,
      });
      let failure: unknown;
      gateway
        .openStream("/v1/code/sessions/cse_1/events/stream", { label: "events.stream" })
        .catch((error: unknown) => {
          failure = error;
        });
      await vi.advanceTimersByTimeAsync(STREAM_CONNECT_TIMEOUT_MS - 1);
      expect(failure).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(failure).toMatchObject({ kind: "rate_limit", status: 429, retryAfterMs: 7_000 });
      expect(gateway.recentRequests()).toMatchObject([
        { label: "events.stream", status: 429, error: "rate_limit" },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries a GET whose body breaks off instead of returning an empty one", async () => {
    let calls = 0;
    const { gateway } = makeGateway({
      fetch: (async () => {
        calls += 1;
        return calls === 1
          ? stalledResponse(AbortSignal.timeout(1))
          : jsonResponse({ data: ["event"] });
      }) as typeof fetch,
    });
    const response = await gateway.request({ method: "GET", path: "/v1/x", label: "test" });
    expect(response.body).toEqual({ data: ["event"] });
    expect(calls).toBe(2);
  });

  it("never sends a POST again once Claude accepted it", async () => {
    let calls = 0;
    const { gateway } = makeGateway({
      fetch: (async () => {
        calls += 1;
        return stalledResponse(AbortSignal.timeout(1));
      }) as typeof fetch,
    });
    await expect(
      gateway.request({ method: "POST", path: "/v1/x", label: "test", body: {}, retryPost: true }),
    ).rejects.toMatchObject({ kind: "network" });
    expect(calls).toBe(1);
  });

  it("ends a body read as soon as the caller aborts", async () => {
    const abort = new AbortController();
    const { gateway } = makeGateway({
      fetch: (async (_input, init) => {
        setTimeout(() => abort.abort(), 1);
        return stalledResponse(init?.signal);
      }) as typeof fetch,
    });
    await expect(
      gateway.request({ method: "GET", path: "/v1/x", label: "test", signal: abort.signal }),
    ).rejects.toMatchObject({ kind: "aborted" });
  });

  describe.each(["request", "stream"] as const)("a %s aborted before it is sent", (kind) => {
    const send = (gateway: ClaudeCloudGateway, signal: AbortSignal) =>
      kind === "request"
        ? gateway.request({ method: "GET", path: "/v1/aborted", label: "test", signal })
        : gateway.openStream("/v1/aborted", { label: "test", signal });

    it("is not sent when it was waiting for a slot", async () => {
      const paths: string[] = [];
      let release: (() => void) | undefined;
      const { gateway } = makeGateway({
        maxConcurrent: 1,
        fetch: (async (input) => {
          const path = new URL(String(input)).pathname;
          paths.push(path);
          if (path === "/v1/first") {
            await new Promise<void>((resolve) => {
              release = resolve;
            });
          }
          return jsonResponse({ ok: true });
        }) as typeof fetch,
      });
      const first = gateway.request({ method: "GET", path: "/v1/first", label: "test" });
      const abort = new AbortController();
      const aborted = send(gateway, abort.signal);
      await vi.waitFor(() => expect(paths).toEqual(["/v1/first"]));
      abort.abort();
      release?.();
      await expect(aborted).rejects.toMatchObject({ kind: "aborted" });
      await first;
      expect(paths).toEqual(["/v1/first"]);
      expect(gateway.recentRequests()).toMatchObject([{ path: "/v1/first" }]);
    });

    it("is not sent when it was waiting for the login token", async () => {
      let calls = 0;
      const abort = new AbortController();
      const { gateway } = makeGateway({
        auth: async () => {
          abort.abort();
          return { token: "test-token" };
        },
        fetch: (async () => {
          calls += 1;
          return jsonResponse({ ok: true });
        }) as typeof fetch,
      });
      await expect(send(gateway, abort.signal)).rejects.toMatchObject({ kind: "aborted" });
      expect(calls).toBe(0);
      expect(gateway.recentRequests()).toEqual([]);
    });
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
