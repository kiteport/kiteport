import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { sanitizeThreadTitle } from "@t3tools/provider-core/server/textGenerationUtils";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import { getCloudRuntime, type CloudRuntime } from "./CloudRuntime.ts";

/** What `sanitizeThreadTitle` makes of a reply with no title in it. */
const EMPTY_TITLE = "New thread";

type ThreadTitleOutcome =
  | { readonly status: "renamed"; readonly title: string }
  | { readonly status: "unchanged" }
  /** T3 shows the message only to someone who asked for a new title. */
  | { readonly status: "failed"; readonly message: string };

/** Titles a thread with its own Claude cloud session instead of T3's text generation model. */
export class CloudThreadTitles extends Context.Service<
  CloudThreadTitles,
  {
    readonly generate: (input: {
      readonly threadId: ThreadId;
      readonly kind: "initial" | "regenerate";
      readonly conversation: string;
      readonly currentTitle: string;
    }) => Effect.Effect<ThreadTitleOutcome>;
  }
>()("kiteport/kiteport/CloudThreadTitles") {}

export const make = (runtime: Pick<CloudRuntime, "titles">): CloudThreadTitles["Service"] =>
  CloudThreadTitles.of({
    generate: Effect.fn("CloudThreadTitles.generate")(function* (input) {
      if (input.conversation.length === 0) {
        return { status: "failed", message: "This thread has no text to title yet." };
      }
      const answer = yield* Effect.promise(() =>
        runtime.titles.generate({
          threadId: input.threadId,
          description: input.conversation,
          waitForSession: input.kind === "initial",
        }),
      );
      if (answer.status === "unavailable") {
        return {
          status: "failed",
          message:
            "This thread's Claude session is not running. Send a message, then regenerate the title.",
        };
      }
      const title = answer.status === "titled" ? sanitizeThreadTitle(answer.title) : EMPTY_TITLE;
      if (title === EMPTY_TITLE) {
        return { status: "failed", message: "Claude did not answer with a title. Try again." };
      }
      if (title === input.currentTitle.trim()) return { status: "unchanged" };
      runtime.titles.rememberGenerated(input.threadId, title);
      return { status: "renamed", title };
    }),
  });

export const layer = Layer.effect(
  CloudThreadTitles,
  Effect.map(ServerConfig.ServerConfig, (config) => make(getCloudRuntime(config.baseDir))),
);
