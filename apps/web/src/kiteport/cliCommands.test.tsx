import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { commandsOn, KiteportCommand, kiteportCommands } from "./cliCommands";

describe("Kiteport command names", () => {
  it("renames commands in translated text and leaves other t3 names", () => {
    expect(kiteportCommands("在主机上运行 `t3 connect link`，然后重启 T3 Code。")).toBe(
      "在主机上运行 `kiteport connect link`，然后重启 T3 Code。",
    );
    expect(kiteportCommands("npx t3 triage")).toBe("npx kiteport triage");
    expect(kiteportCommands("npx t3@1.2.3")).toBe("npx kiteport@1.2.3");
    expect(kiteportCommands("t3@1.2.3 で再接続しました。")).toBe(
      "kiteport@1.2.3 で再接続しました。",
    );
    expect(
      kiteportCommands("t3 を停止し、t3를 중지, 停止 t3，重启 t3。Arrêtez t3. t3-Befehl"),
    ).toBe(
      "kiteport を停止し、kiteport를 중지, 停止 kiteport，重启 kiteport。Arrêtez kiteport. kiteport-Befehl",
    );
    expect(kiteportCommands("~/.t3 t3/branch t3.json t3.chat t3-dev @t3 x")).toBe(
      "~/.t3 t3/branch t3.json t3.chat t3-dev @t3 x",
    );
  });

  it("renames commands only for the machine that serves the page", () => {
    const primary = EnvironmentId.make("primary");
    const other = EnvironmentId.make("other");
    expect(commandsOn(primary, "t3 connect link", primary)).toBe("kiteport connect link");
    expect(commandsOn(other, "t3 connect link", primary)).toBe("t3 connect link");
    expect(commandsOn(other, "t3 connect link", null)).toBe("t3 connect link");
  });

  it("renders a renamed command", () => {
    expect(renderToStaticMarkup(<KiteportCommand>t3 auth pairing create</KiteportCommand>)).toBe(
      "<code>kiteport auth pairing create</code>",
    );
    expect(
      renderToStaticMarkup(
        <KiteportCommand>
          t3 auth connect-device approve <b>ABCD</b>
        </KiteportCommand>,
      ),
    ).toBe("<code>kiteport auth connect-device approve <b>ABCD</b></code>");
  });
});
