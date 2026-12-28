import { TextGenerationError } from "@t3tools/contracts/git";
import type { OrchestrationV2ProviderCapabilities } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { makeLazyProviderAdapter } from "@t3tools/provider-core/server/lazyAdapter";
import {
  ProviderAdapter,
  type ProviderAdapterEvent,
  type ProviderAdapterEventSubscription,
} from "@t3tools/provider-core/server/ProviderAdapter";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { buildServerProvider } from "@t3tools/provider-core/server/snapshotProbe";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";

import {
  ClaudeAgentSdkQueryRunner,
  ClaudeProviderCapabilities,
  type ClaudeAdapterDriverEnv,
} from "../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import { resolveClaudeModelCatalog } from "../provider/ClaudeModelCatalog.ts";
import { ProviderDriverError } from "../provider/Errors.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ServerConfig from "../config.ts";
import { formatClientGateTransition } from "./ClientConnectionCoordinator.ts";
import { getCloudRuntime } from "./CloudRuntime.ts";
import { cloudClaudeConfigDir, makeCloudQueryRunner } from "./CloudQueryRunner.ts";

const DRIVER_KIND = ProviderDriverKind.make("claudeAgent");
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);
const MODEL_REFRESH_INTERVAL = "1 hour";

/**
 * Claude Code version reported to T3, which rates it against the model manifest's `claudeAgent`
 * policy. It has to be a Claude Code version (Kiteport's own rates as unsupported). This one was
 * recorded from a cloud session's `init` event.
 */
export const CLOUD_CLAUDE_CODE_VERSION = "2.1.354";

/**
 * Cloud sessions support steering, interrupt, resume and subagent child threads; conversation
 * rollback/fork are limited. Cloud sessions run cloud-provided MCP tools in model turns and answer
 * `mcp_status`, but the cloud events API rejects direct `mcp_call` requests
 * (`direct_execution_not_accepted`), so dynamic tool callbacks (MCP Apps actions) are off.
 */
export const CloudProviderCapabilities = {
  ...ClaudeProviderCapabilities,
  threads: {
    ...ClaudeProviderCapabilities.threads,
    canRollbackThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
  },
  tools: {
    ...ClaudeProviderCapabilities.tools,
    supportsMcpTools: true,
    supportsDynamicToolCallbacks: false,
  },
  checkpointing: {
    ...ClaudeProviderCapabilities.checkpointing,
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: false,
  },
} satisfies OrchestrationV2ProviderCapabilities;

const withCloudCapabilitiesEvent = (event: ProviderAdapterEvent): ProviderAdapterEvent =>
  event.type === "provider_session.updated"
    ? {
        ...event,
        providerSession: { ...event.providerSession, capabilities: CloudProviderCapabilities },
      }
    : event;

const withCloudCapabilitiesSubscription = (
  subscription: ProviderAdapterEventSubscription,
): ProviderAdapterEventSubscription => ({
  ...subscription,
  events: subscription.events.pipe(Stream.map(withCloudCapabilitiesEvent)),
});

/**
 * The upstream Claude adapter hard-codes its own capabilities after load, on each session, and
 * in its provider_session.updated events. Override all three so the cloud limits stay honest.
 */
export function withCloudCapabilities(
  adapter: ProviderAdapter["Service"],
): ProviderAdapter["Service"] {
  return ProviderAdapter.of({
    ...adapter,
    getCapabilities: Effect.fn("ClaudeCloudAdapter.getCapabilities")(() =>
      Effect.succeed(CloudProviderCapabilities),
    ),
    openSession: Effect.fn("ClaudeCloudAdapter.openSession")((input) =>
      adapter.openSession(input).pipe(
        Effect.map((runtime) => {
          const subscribeEvents = runtime.subscribeEvents;
          return {
            ...runtime,
            get providerSession() {
              return { ...runtime.providerSession, capabilities: CloudProviderCapabilities };
            },
            events: runtime.events.pipe(Stream.map(withCloudCapabilitiesEvent)),
            ...(subscribeEvents === undefined
              ? {}
              : {
                  subscribeEvents: (accept?: Parameters<typeof subscribeEvents>[0]) =>
                    subscribeEvents(accept).pipe(Effect.map(withCloudCapabilitiesSubscription)),
                }),
          };
        }),
      ),
    ),
  });
}

const CLOUD_PRESENTATION = {
  displayName: "Claude",
  showInteractionModeToggle: true,
  reportsContextWindow: true,
} as const;

function unsupportedTextGeneration(): ProviderTextGeneration {
  const fail = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "Text generation is not wired to Claude Cloud yet.",
      }),
    );
  return {
    generateTranscriptionPostProcessing: () => fail("generateTranscriptionPostProcessing"),
    generateCommitMessage: () => fail("generateCommitMessage"),
    generatePrContent: () => fail("generatePrContent"),
    generateBranchName: () => fail("generateBranchName"),
    generateThreadTitle: () => fail("generateThreadTitle"),
    generateReviewGuide: () => fail("generateReviewGuide"),
  } as unknown as ProviderTextGeneration;
}

export type ClaudeCloudDriverEnv = ClaudeAdapterDriverEnv | ModelManifest.ModelManifest;

export const ClaudeCloudDriver: ProviderDriver<ClaudeSettings, ClaudeCloudDriverEnv> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Claude",
    supportsMultipleInstances: true,
  },
  configSchema: ClaudeSettings,
  defaultConfig: (): ClaudeSettings => decodeClaudeSettings({}),
  create: Effect.fn("ClaudeCloudDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const serverConfig = yield* ServerConfig.ServerConfig;
    const runtime = getCloudRuntime(serverConfig.baseDir);
    const gateTransition = runtime.enableClientPauseGate();
    if (gateTransition !== undefined) {
      yield* Effect.logInfo(formatClientGateTransition(gateTransition), {
        connectedClients: gateTransition.connectedClients,
        paused: gateTransition.paused,
      });
    }
    const cloudRunner = makeCloudQueryRunner(runtime, {
      attachmentsDir: serverConfig.attachmentsDir,
    });
    const continuationGroupKey = `claude-cloud:${instanceId}`;

    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey,
    });

    // T3 Code publishes new models in its live manifest; the bundled one is only the offline fallback.
    const manifest = yield* ModelManifest.ModelManifest;
    const modelCatalog = manifest.current.pipe(
      Effect.map((data) =>
        resolveClaudeModelCatalog(
          ModelManifest.resolveProviderCatalog(data, DRIVER_KIND) ?? undefined,
        ),
      ),
    );

    const buildSnapshot = Effect.gen(function* () {
      const { models } = yield* modelCatalog;
      const account = runtime.client.accountStatus();
      const checkedAt = DateTime.formatIso(DateTime.nowUnsafe());
      const planLabel = account.plan !== undefined ? `Claude ${account.plan}` : undefined;
      const message = account.authenticated
        ? undefined
        : account.expired
          ? "The Claude login expired. Run `kiteport login` to sign in again."
          : "Not logged in. Run `kiteport up` or `kiteport login` to sign in to claude.ai.";
      const draft = buildServerProvider({
        presentation: CLOUD_PRESENTATION,
        enabled,
        checkedAt,
        models: models.map((entry) => entry.model),
        probe: {
          installed: true,
          version: CLOUD_CLAUDE_CODE_VERSION,
          status: account.authenticated ? "ready" : "warning",
          auth: {
            status: account.authenticated ? "authenticated" : "unauthenticated",
            ...(account.email !== undefined ? { email: account.email } : {}),
            ...(planLabel !== undefined ? { label: planLabel, type: account.plan } : {}),
          },
          ...(message !== undefined ? { message } : {}),
          usageLimits: runtime.readUsageLimits(checkedAt),
        },
      });
      return stampIdentity(draft);
    });

    const initialSnapshot = yield* buildSnapshot;
    const currentSnapshot = yield* Ref.make(initialSnapshot);
    const snapshotChanges = yield* Effect.acquireRelease(
      PubSub.unbounded<ServerProvider>(),
      PubSub.shutdown,
    );
    const refreshSnapshot = Effect.gen(function* () {
      const next = yield* buildSnapshot;
      yield* Ref.set(currentSnapshot, next);
      yield* PubSub.publish(snapshotChanges, next);
      return next;
    });
    const snapshot: ManagedServerProvider = {
      resolveMaintenance: () =>
        Effect.succeed({ provider: DRIVER_KIND, packageName: null, update: null }),
      getSnapshot: Ref.get(currentSnapshot),
      refresh: refreshSnapshot,
      refreshUsage: (options) =>
        Effect.promise(() => runtime.refreshUsageLimits({ fresh: options?.fresh === true })).pipe(
          Effect.flatMap((changed) => (changed ? Effect.asVoid(refreshSnapshot) : Effect.void)),
        ),
      streamChanges: Stream.fromPubSub(snapshotChanges),
      applyUsageLimits: () => Effect.void,
    };
    // Opening the model picker refreshes the manifest too; this covers startup and servers that
    // run for days without anyone opening it.
    const shownManifest = yield* Ref.make((yield* manifest.current).updatedAt);
    yield* manifest.refresh.pipe(
      Effect.flatMap(({ updatedAt }) =>
        Ref.getAndSet(shownManifest, updatedAt).pipe(
          Effect.flatMap((shown) =>
            shown === updatedAt ? Effect.void : Effect.asVoid(refreshSnapshot),
          ),
        ),
      ),
      Effect.repeat(Schedule.spaced(MODEL_REFRESH_INTERVAL)),
      Effect.forkScoped,
    );
    const runSnapshot = Effect.runForkWith(yield* Effect.context<never>());
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        runtime.onUsageLimitsChanged(() => {
          runSnapshot(refreshSnapshot);
        }),
      ),
      (unsubscribe) => Effect.sync(unsubscribe),
    );

    const orchestrationAdapter = yield* makeLazyProviderAdapter({
      instanceId,
      driver: DRIVER_KIND,
      hasNeedsOwnTurn: true,
      getCapabilities: () => Effect.succeed(CloudProviderCapabilities),
      planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
      loadModule: () => import("../orchestration-v2/Adapters/ClaudeAdapter.ts"),
      create: ({ createClaudeAdapter }) =>
        createClaudeAdapter(
          {
            instanceId,
            displayName,
            accentColor,
            environment: [
              ...environment,
              {
                name: "CLAUDE_CONFIG_DIR",
                value: cloudClaudeConfigDir(runtime.config.homeDir),
                sensitive: false,
              },
            ],
            enabled,
            config,
          },
          { modelCatalog },
        ).pipe(Effect.map(withCloudCapabilities)),
    }).pipe(
      Effect.provideService(ClaudeAgentSdkQueryRunner, cloudRunner),
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: `Failed to build the Claude Cloud adapter: ${String(cause)}`,
            cause,
          }),
      ),
    );

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity: {
        ...defaultProviderContinuationIdentity({ driverKind: DRIVER_KIND, instanceId }),
        continuationKey: continuationGroupKey,
      },
      displayName,
      accentColor,
      enabled,
      snapshot,
      invalidateCaches: Effect.void,
      orchestrationAdapter,
      textGeneration: unsupportedTextGeneration(),
    } satisfies ProviderInstance;
  }),
};
