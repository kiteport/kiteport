import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type { ProviderAdapterEvent } from "@t3tools/provider-core/server/ProviderAdapter";
import { satisfiesSemverRange } from "@t3tools/shared/semver";
import * as ServerConfig from "../config.ts";
import { ClaudeProviderCapabilities } from "../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import {
  ClaudeCloudDriver,
  type ClaudeCloudDriverEnv,
  CLOUD_CLAUDE_CODE_VERSION,
  CloudProviderCapabilities,
  withCloudCapabilities,
} from "./ClaudeCloudDriver.ts";

// A T3 Code bump can raise the floor; bump the constant to a newer cloud version when this fails.
it("reports a Claude Code version T3 recommends", () => {
  const advisory = ModelManifest.providerCompatibility(
    ModelManifest.BUNDLED_MODEL_MANIFEST,
    ProviderDriverKind.make("claudeAgent"),
    CLOUD_CLAUDE_CODE_VERSION,
  );
  expect(advisory).toMatchObject({ status: "supported", message: null });
  expect(satisfiesSemverRange(CLOUD_CLAUDE_CODE_VERSION, advisory!.recommendedRange!)).toBe(true);
});

describe("Claude Cloud capabilities", () => {
  it("declares the cloud limits honestly", () => {
    expect(CloudProviderCapabilities.threads.canRollbackThread).toBe(false);
    expect(CloudProviderCapabilities.threads.canForkFromTurn).toBe(false);
    expect(CloudProviderCapabilities.threads.canForkFromSubagentThread).toBe(false);
    expect(CloudProviderCapabilities.checkpointing.providerCanRollbackConversation).toBe(false);
    expect(CloudProviderCapabilities.checkpointing.providerRollbackReturnsSnapshot).toBe(false);
    expect(CloudProviderCapabilities.tools.supportsMcpTools).toBe(true);
    expect(CloudProviderCapabilities.tools.supportsDynamicToolCallbacks).toBe(false);
    expect(CloudProviderCapabilities.subagents.supportsSubagents).toBe(true);
    expect(CloudProviderCapabilities.subagents.emitsSubagentLifecycle).toBe(true);
  });

  it.effect(
    "keeps the cloud capabilities after the upstream adapter loads and opens a session",
    () =>
      Effect.gen(function* () {
        const upstreamEvent = {
          type: "provider_session.updated",
          driver: "claudeAgent",
          providerSession: { capabilities: ClaudeProviderCapabilities },
        } as unknown as ProviderAdapterEvent;
        const fakeAdapter = {
          getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
          openSession: () =>
            Effect.succeed({
              providerSession: {
                capabilities: ClaudeProviderCapabilities,
              },
              events: Stream.make(upstreamEvent),
              subscribeEvents: () =>
                Effect.succeed({
                  events: Stream.make(upstreamEvent),
                  close: Effect.void,
                }),
            }),
        } as unknown as Parameters<typeof withCloudCapabilities>[0];
        const wrapped = withCloudCapabilities(fakeAdapter);
        expect(yield* wrapped.getCapabilities()).toEqual(CloudProviderCapabilities);
        const runtime = yield* Effect.scoped(wrapped.openSession({} as never));
        expect(runtime.providerSession.capabilities).toEqual(CloudProviderCapabilities);
        const [event] = Array.from(yield* Stream.runCollect(runtime.events));
        expect(event?.type).toBe("provider_session.updated");
        if (event?.type === "provider_session.updated") {
          expect(event.providerSession.capabilities).toEqual(CloudProviderCapabilities);
        }
        const subscription = yield* runtime.subscribeEvents!();
        const [subscribed] = Array.from(yield* Stream.runCollect(subscription.events));
        expect(subscribed?.type).toBe("provider_session.updated");
        if (subscribed?.type === "provider_session.updated") {
          expect(subscribed.providerSession.capabilities).toEqual(CloudProviderCapabilities);
        }
      }),
  );
});

describe("Claude Cloud models", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.effect("shows a model published after this build without waiting for a release", () =>
    Effect.gen(function* () {
      // Keeps the account check off this machine's keychain.
      vi.stubEnv("KITEPORT_CLAUDE_ACCESS_TOKEN", "test-token");
      const published: ModelManifest.ModelManifestData = {
        ...ModelManifest.BUNDLED_MODEL_MANIFEST,
        updatedAt: "2099-01-01T00:00:00Z",
        providers: {
          claudeAgent: {
            defaults: { chat: "claude-next" },
            profiles: {},
            models: [{ slug: "claude-next", name: "Claude Next", status: "current" }],
          },
        },
      };
      const fetched = yield* Deferred.make<void>();
      let live = ModelManifest.BUNDLED_MODEL_MANIFEST;
      const refresh = Deferred.await(fetched).pipe(
        Effect.map(() => {
          live = published;
          return live;
        }),
      );
      const layerManifest = Layer.succeed(ModelManifest.ModelManifest, {
        current: Effect.sync(() => live),
        refresh,
        forceRefresh: refresh,
        refreshOnDemand: refresh,
        refreshInBackground: Effect.void,
      });
      // The adapter is lazy, so its own services are never reached here.
      const driverEnv = Layer.mergeAll(
        layerManifest,
        ServerConfig.layerTest(process.cwd(), { prefix: "kiteport-cloud-driver-" }),
      ).pipe(
        Layer.provideMerge(NodeServices.layer),
      ) as unknown as Layer.Layer<ClaudeCloudDriverEnv>;

      yield* Effect.gen(function* () {
        const instance = yield* ClaudeCloudDriver.create({
          instanceId: ProviderInstanceId.make("claudeAgent"),
          displayName: undefined,
          accentColor: undefined,
          environment: [],
          enabled: true,
          config: ClaudeCloudDriver.defaultConfig(),
        });
        const offline = yield* instance.snapshot.getSnapshot;
        expect(offline.models.map((model) => model.slug)).toContain("claude-haiku-5-5");
        expect(offline.version).toBe(CLOUD_CLAUDE_CODE_VERSION);

        yield* Deferred.succeed(fetched, undefined);
        yield* Effect.yieldNow;
        const online = yield* instance.snapshot.getSnapshot;
        expect(online.models).toEqual([
          expect.objectContaining({ slug: "claude-next", isDefault: true }),
        ]);
      }).pipe(Effect.scoped, Effect.provide(driverEnv));
    }),
  );
});
