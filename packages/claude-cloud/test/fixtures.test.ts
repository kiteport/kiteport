// oxlint-disable effecttsgo/node-builtin-import -- fixture tests read JSON files from disk
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { describe, expect, it } from "vite-plus/test";

import { CloudStore } from "../src/store.ts";
import {
  ANDROID_CLIENT_BUILD,
  ANDROID_CLIENT_VERSION,
  ANDROID_EMULATED_OS_VERSION,
  IOS_CLIENT_BUILD,
  IOS_CLIENT_VERSION,
} from "../src/transport.ts";
import { normalizeEnvironment, normalizeEvent, normalizeSession } from "../src/types.ts";

const fixturesDir = NodePath.join(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "fixtures",
);
const readJson = (name: string) =>
  JSON.parse(NodeFS.readFileSync(NodePath.join(fixturesDir, name), "utf8")) as Record<
    string,
    unknown
  >;

describe("golden fixtures (shape drift detection)", () => {
  it("golden-shapes lists the fields the normalizers rely on", () => {
    const golden = readJson("golden-shapes.json");
    expect(Array.isArray(golden.session)).toBe(true);
    expect(golden.session).toContain("worker_status");
    expect(golden.session).toContain("environment_kind");
    expect(golden.essentialEventTypes).toEqual(["user", "system", "assistant", "result"]);
  });

  it("normalizes a live-shaped session list payload", () => {
    const golden = readJson("golden-shapes.json");
    const raw = Object.fromEntries(
      (golden.session as string[]).map((key) => [
        key,
        key === "config"
          ? { model: "claude-sonnet-5-5", origin: "ios", sources: [], outcomes: [] }
          : key === "external_metadata"
            ? { context_usage: { max_tokens: 400000, used_tokens: 10 } }
            : key === "worker_status"
              ? "idle"
              : key === "status"
                ? "active"
                : key === "environment_kind"
                  ? "anthropic_cloud"
                  : key === "tags"
                    ? ["kiteport"]
                    : "value",
      ]),
    );
    raw.id = "session_abc";
    const session = normalizeSession(raw);
    expect(session.id).toBe("session_abc");
    expect(session.workerStatus).toBe("idle");
    expect(session.environmentKind).toBe("anthropic_cloud");
    expect(session.config?.model).toBe("claude-sonnet-5-5");
    expect(session.tags).toEqual(["kiteport"]);
  });

  it("oauth-browser-exchange carries the redacted token/profile fields the browser login reads", () => {
    const exchange = readJson("oauth-browser-exchange.json");
    expect(exchange.token).toMatchObject({
      access_token: expect.stringMatching(/^sk-ant-oat01-/),
      refresh_token: expect.stringMatching(/^sk-ant-ort01-/),
      expires_in: 28_800,
    });
    expect(exchange.token).toMatchObject({
      account: { uuid: expect.any(String), email_address: expect.stringContaining("@") },
      organization: { uuid: expect.any(String), name: expect.any(String) },
    });
    expect(exchange.profile).toMatchObject({
      account: { email: expect.stringContaining("@"), has_claude_max: true },
      organization: { uuid: expect.any(String), organization_type: "claude_max" },
    });
    expect(exchange.refreshedToken).toMatchObject({
      access_token: expect.any(String),
      refresh_token: expect.any(String),
    });
  });

  it("normalizes a wrapped session detail response", () => {
    const detail = {
      response_shape: { id: "cse_abc", status: "active", worker_status: "running" },
    };
    const session = normalizeSession(detail);
    expect(session.id).toBe("cse_abc");
    expect(session.workerStatus).toBe("running");
  });

  it("normalizes live-shaped environment rows", () => {
    const environment = normalizeEnvironment({
      id: "env_1",
      name: "Unrestricted",
      description: "",
      archived_at: null,
      config: { type: "anthropic_cloud", networking: { type: "unrestricted" } },
    });
    expect(environment).toMatchObject({
      id: "env_1",
      name: "Unrestricted",
      archived: false,
      configType: "anthropic_cloud",
      networking: "unrestricted",
    });
    expect(environment.raw.id).toBe("env_1");
  });

  it("ingests the sanitized live event log and reproduces the turn", () => {
    const sample = readJson("session-events-sample.json");
    const events = (sample.events as Array<Record<string, unknown>>)
      .map(normalizeEvent)
      .filter((event) => event !== undefined);
    expect(events.length).toBe(10);
    expect(events.map((event) => event.eventType)).toEqual([
      "env_manager_log",
      "user",
      "system",
      "assistant",
      "user",
      "control_request",
      "control_response",
      "assistant",
      "rate_limit_event",
      "result",
    ]);
    const control = events.find((event) => event.eventType === "control_request")!;
    const request = control.payload.request as Record<string, unknown>;
    expect(request.subtype).toBe("can_use_tool");
    expect(request.tool_name).toBe("AskUserQuestion");
    expect((request.input as { questions: unknown[] }).questions.length).toBe(1);
    const result = events.at(-1)!;
    expect(result.payload.type).toBe("result");
    expect(result.payload.subtype).toBe("success");

    const store = new CloudStore({ path: ":memory:" });
    const ingested = store.ingestEvents("session_abc", events);
    expect(ingested.cursor).toBe(10);
    expect(ingested.gap).toBe(false);
    expect(store.getEvents("session_abc").length).toBe(10);
    store.close();
  });

  it("mobile app version fixture matches the emulated client identity", () => {
    const fixture = readJson("mobile-app-versions.json") as {
      ios: Record<string, unknown>;
      android: Record<string, unknown>;
    };
    expect(fixture.ios.version).toBe(IOS_CLIENT_VERSION);
    expect(fixture.ios.build).toBe(IOS_CLIENT_BUILD);
    expect(fixture.ios.binaryAnalyzedVersion).toBe(IOS_CLIENT_VERSION);
    expect(fixture.ios.emulatedClientVersion).toBe(IOS_CLIENT_VERSION);
    expect(fixture.ios.emulatedClientBuild).toBe(IOS_CLIENT_BUILD);
    expect(fixture.ios.verifiedLive).toBe(true);
    expect(fixture.android.version).toBe(ANDROID_CLIENT_VERSION);
    expect(fixture.android.binaryAnalyzedVersion).toBe(ANDROID_CLIENT_VERSION);
    expect(fixture.android.emulatedClientVersion).toBe(ANDROID_CLIENT_VERSION);
    expect(fixture.android.emulatedClientBuild).toBe(ANDROID_CLIENT_BUILD);
    expect(fixture.android.emulatedOsVersion).toBe(ANDROID_EMULATED_OS_VERSION);
    expect(fixture.android.verifiedLive).toBe(true);
    expect(fixture.android.derivedClientHeaders).toContain("anthropic-client-timezone");
    expect(fixture.android.derivedClientHeaders).not.toContain("Anthropic-Client-Form-Factor");
  });

  it("golden shapes track the emulated mobile versions", () => {
    const golden = readJson("golden-shapes.json") as { mobile: Record<string, unknown> };
    expect(golden.mobile.iosVersion).toBe(IOS_CLIENT_VERSION);
    expect(golden.mobile.androidVersion).toBe(ANDROID_CLIENT_VERSION);
  });
});
