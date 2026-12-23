import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { ProviderAdapterEvent } from "@t3tools/provider-core/server/ProviderAdapter";
import { ClaudeProviderCapabilities } from "../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import { CloudProviderCapabilities, withCloudCapabilities } from "./ClaudeCloudDriver.ts";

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
