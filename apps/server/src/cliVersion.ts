// A static JSON import: rolldown drops the manifest's named exports from the shared chunk when
// binMain reads `.default` off a dynamic `import("../package.json")`, breaking the whole bundle.
import packageJson from "../package.json" with { type: "json" };

/** Prints what Effect's `Command.run` prints for `--version`, without loading Effect's CLI. */
export function printCliVersion(): void {
  const { NO_COLOR, FORCE_COLOR, TERM } = process.env;
  const color =
    TERM !== "dumb" &&
    !NO_COLOR &&
    ((!!FORCE_COLOR && FORCE_COLOR !== "0" && FORCE_COLOR.toLowerCase() !== "false") ||
      process.stdout.isTTY === true);
  const { version, t3codeBase } = packageJson;
  process.stdout.write(
    color
      ? `\x1b[1mkiteport\x1b[0m \x1b[2mv\x1b[0m\x1b[1m${version}\x1b[0m (T3 Code ${t3codeBase})\n\x1b[2mUnofficial; not affiliated with T3 Tools, Inc. or Anthropic.\x1b[0m\n`
      : `kiteport v${version} (T3 Code ${t3codeBase})\nUnofficial; not affiliated with T3 Tools, Inc. or Anthropic.\n`,
  );
}
