import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../test/render";
import { KiteportUnofficialNote } from "./KiteportUnofficialNote";

describe("KiteportUnofficialNote", () => {
  it("renders the unofficial attribution", async () => {
    await using screen = await render(<KiteportUnofficialNote />, { router: false });

    await expect
      .element(
        screen.getByText(
          "Kiteport is unofficial, not affiliated with T3 Tools, Inc. or Anthropic.",
        ),
      )
      .toBeVisible();
  });
});
