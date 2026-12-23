import {
  ClaudeSettings,
  ProviderDriverKind,
  TextGenerationError,
  type OrchestrationV2ProviderCapabilities,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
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
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { buildServerProvider } from "@t3tools/provider-core/server/snapshotProbe";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";

import packageJson from "../../package.json" with { type: "json" };
import {
  ClaudeAgentSdkQueryRunner,
  ClaudeProviderCapabilities,
  type ClaudeAdapterDriverEnv,
} from "../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import { BUNDLED_CLAUDE_MODEL_CATALOG } from "../provider/ClaudeModelCatalog.ts";
import { ProviderDriverError } from "../provider/Errors.ts";
import * as ServerConfig from "../config.ts";
import { formatClientGateTransition } from "./ClientConnectionCoordinator.ts";
import { getCloudRuntime } from "./CloudRuntime.ts";
import { makeCloudQueryRunner } from "./CloudQueryRunner.ts";

const DRIVER_KIND = ProviderDriverKind.make("claudeAgent");
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

/** Cloud sessions support steering, interrupt and resume; conversation rollback/fork are limited. */
const CloudProviderCapabilities = {
  ...ClaudeProviderCapabilities,
  threads: {
    ...ClaudeProviderCapabilities.threads,
    canRollbackThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
  },
  checkpointing: {
    ...ClaudeProviderCapabilities.checkpointing,
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: false,
  },
} satisfies OrchestrationV2ProviderCapabilities;

const CLOUD_PRESENTATION = {
  displayName: "Claude",
  showInteractionModeToggle: true,
  reportsContextWindow: true,
} as const;

function cloudModels(): ReadonlyArray<ServerProviderModel> {
  return BUNDLED_CLAUDE_MODEL_CATALOG.models.map((entry) => entry.model);
}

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

export type ClaudeCloudDriverEnv = ClaudeAdapterDriverEnv;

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
    const cloudRunner = makeCloudQueryRunner(runtime);
    const continuationGroupKey = `claude-cloud:${instanceId}`;

    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey,
    });

    const buildSnapshot = (): ServerProvider => {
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
        models: cloudModels(),
        probe: {
          installed: true,
          version: packageJson.version,
          status: account.authenticated ? "ready" : "warning",
          auth: {
            status: account.authenticated ? "authenticated" : "unauthenticated",
            ...(account.email !== undefined ? { email: account.email } : {}),
            ...(planLabel !== undefined ? { label: planLabel, type: account.plan } : {}),
          },
          ...(message !== undefined ? { message } : {}),
        },
      });
      return stampIdentity(draft);
    };

    const initialSnapshot = buildSnapshot();
    const currentSnapshot = yield* Ref.make(initialSnapshot);
    const snapshotChanges = yield* Effect.acquireRelease(
      PubSub.unbounded<ServerProvider>(),
      PubSub.shutdown,
    );
    const refreshSnapshot = Effect.gen(function* () {
      const next = buildSnapshot();
      yield* Ref.set(currentSnapshot, next);
      yield* PubSub.publish(snapshotChanges, next);
      return next;
    });
    const snapshot: ManagedServerProvider = {
      resolveMaintenance: () =>
        Effect.succeed({ provider: DRIVER_KIND, packageName: null, update: null }),
      getSnapshot: Ref.get(currentSnapshot),
      refresh: refreshSnapshot,
      refreshUsage: () => Effect.void,
      streamChanges: Stream.fromPubSub(snapshotChanges),
      applyUsageLimits: () => Effect.void,
    };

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
            environment,
            enabled,
            config,
          },
          {},
        ),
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
