#!/usr/bin/env node
// oxlint-disable t3code/namespace-node-imports -- plain node staging script
// Stages the publishable `kiteport` npm launcher package.
// Usage: node scripts/kiteport-launcher/build.mjs --version 0.1.17-kiteport.0 [--output-dir dist-npm]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? fallback : args[index + 1];
};

const serverPackage = JSON.parse(
  fs.readFileSync(path.join(root, "apps/server/package.json"), "utf8"),
);
const version = flag("version", serverPackage.version);
const outputDir = path.resolve(root, flag("output-dir", "dist-npm"));

function latestMigrationId() {
  const dir = path.join(root, "apps/server/src/persistence/Migrations");
  let max = 0;
  for (const name of fs.readdirSync(dir)) {
    const id = /^(\d+)_\w+\.ts$/.exec(name)?.[1];
    if (id !== undefined) max = Math.max(max, Number(id));
  }
  return max;
}

const databaseMigration = Number(flag("database-migration", latestMigrationId()));

const manifest = {
  name: "kiteport",
  version,
  description:
    "T3 Code environments for Claude Code Cloud — every thread runs in its own cloud VM. An independent add-on environment for the T3 Code app. Not affiliated with T3 Tools, Inc. or Anthropic.",
  license: "GPL-3.0-or-later",
  repository: {
    type: "git",
    url: "git+https://github.com/kiteport/kiteport.git",
    directory: "scripts/kiteport-launcher",
  },
  homepage: "https://kiteport.dev",
  bugs: { url: "https://github.com/kiteport/kiteport/issues" },
  keywords: [
    "t3-code",
    "t3code",
    "claude-code",
    "claude-code-cloud",
    "cloud",
    "environment",
    "kiteport",
  ],
  bin: { kiteport: "bin/kiteport.mjs" },
  files: ["bin", "README.md", "LICENSE", "LICENSE-t3code"],
  engines: { node: ">=22.16" },
  // `t3code` is kept for the shared release helpers; `kiteport` is the canonical field.
  t3code: { databaseMigration },
  kiteport: { databaseMigration },
};

const packageDir = path.join(outputDir, "kiteport");
fs.rmSync(packageDir, { recursive: true, force: true });
fs.mkdirSync(path.join(packageDir, "bin"), { recursive: true });
fs.writeFileSync(path.join(packageDir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
fs.copyFileSync(
  path.join(root, "scripts/kiteport-launcher/kiteport.mjs"),
  path.join(packageDir, "bin/kiteport.mjs"),
);
fs.chmodSync(path.join(packageDir, "bin/kiteport.mjs"), 0o755);
for (const file of ["README.md", "LICENSE", "LICENSE-t3code"]) {
  fs.copyFileSync(path.join(root, file), path.join(packageDir, file));
}
fs.writeFileSync(
  path.join(packageDir, "bin/bin.mjs"),
  `// Compatibility entry: some services invoke dist/bin.mjs.\nimport "./kiteport.mjs";\n`,
);
console.log(
  `[kiteport-launcher] staged ${packageDir} (kiteport@${version}, migration ${databaseMigration})`,
);
