import { describe, expect, it } from "@effect/vitest";

import { prContentFromCommits } from "./CloudTextGeneration.ts";

describe("prContentFromCommits", () => {
  it("names the PR after the first commit and lists all of them, oldest first", () => {
    const commitSummary = "2222222 test: cover the export\n1111111 feat: add the export\n";
    expect(prContentFromCommits({ commitSummary, headBranch: "t3/1234abcd" })).toEqual({
      title: "feat: add the export",
      body: "- feat: add the export\n- test: cover the export",
    });
  });

  it("keeps the repository's PR template below the commits", () => {
    expect(
      prContentFromCommits({
        commitSummary: "1111111 feat: add the export",
        headBranch: "t3/1234abcd",
        changeRequestTemplate: "## Testing\n",
      }).body,
    ).toBe("- feat: add the export\n\n## Testing");
  });
});
