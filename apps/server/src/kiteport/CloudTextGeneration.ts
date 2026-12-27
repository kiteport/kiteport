import type {
  PrContentGenerationInput,
  PrContentGenerationResult,
} from "@t3tools/provider-core/server/textGeneration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as TextGeneration from "../textGeneration/TextGeneration.ts";

/** PR text from the branch's commits, like `gh pr create --fill-first`. */
export function prContentFromCommits(
  input: Pick<PrContentGenerationInput, "commitSummary" | "headBranch" | "changeRequestTemplate">,
): PrContentGenerationResult {
  const subjects = input.commitSummary
    .split("\n")
    .flatMap((line) => /^[0-9a-f]{7,64} (.*\S)/.exec(line)?.[1] ?? [])
    .toReversed();
  const template = input.changeRequestTemplate?.trim() ?? "";
  return {
    title: subjects[0] ?? input.headBranch,
    body: [subjects.map((subject) => `- ${subject}`).join("\n"), template]
      .filter((part) => part.length > 0)
      .join("\n\n"),
  };
}

/**
 * T3 opens no PR without generated text, and Kiteport has no provider that writes any: T3's default
 * is a Codex model, and a cloud session only for this would cost several Claude requests. A text
 * generator that the user set up in T3 is still asked first.
 */
export const layer = Layer.effect(
  TextGeneration.TextGeneration,
  Effect.map(TextGeneration.TextGeneration, (upstream) =>
    TextGeneration.TextGeneration.of({
      ...upstream,
      generatePrContent: Effect.fn("CloudTextGeneration.generatePrContent")((input) =>
        upstream.generatePrContent(input).pipe(
          Effect.catch((cause) =>
            Effect.logInfo("Wrote the pull request text from the branch's commits", {
              cwd: input.cwd,
              reason: cause.detail,
            }).pipe(Effect.as(prContentFromCommits(input))),
          ),
        ),
      ),
    }),
  ),
).pipe(Layer.provideMerge(TextGeneration.layer));
