import { describe, expect, it } from "vite-plus/test";

import { APP_BASE_NAME, APP_DISPLAY_NAME, APP_UNOFFICIAL_NOTE } from "../branding";
import { resolveWebAppStageLabel } from "../branding.logic";

describe("Kiteport web branding", () => {
  it("names the web client Kiteport and states the unofficial attribution", () => {
    expect(APP_BASE_NAME).toBe("Kiteport");
    expect(APP_DISPLAY_NAME.startsWith("Kiteport")).toBe(true);
    expect(APP_UNOFFICIAL_NOTE).toContain(
      "unofficial, not affiliated with T3 Tools, Inc. or Anthropic",
    );
  });

  it("labels production web builds as unofficial", () => {
    expect(resolveWebAppStageLabel({ hostedAppChannel: null, development: false })).toBe(
      "Unofficial",
    );
    expect(resolveWebAppStageLabel({ hostedAppChannel: null, development: true })).toBe("Dev");
    expect(resolveWebAppStageLabel({ hostedAppChannel: "nightly", development: false })).toBe(
      "Nightly",
    );
  });
});
