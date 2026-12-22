#!/usr/bin/env node
// Reports the newest stable upstream T3 Code release tag. Writes it to /tmp/kiteport-upstream-newer
// when it is newer than the pinned base tag, so the workflow can open a rebase PR.
// oxlint-disable t3code/namespace-node-imports -- CI helper script
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const policy = JSON.parse(
  fs.readFileSync(path.join(root, "scripts/kiteport/upstream-policy.json"), "utf8"),
);
const base = policy.baseTag;
const baseVersion = base.replace(/^v/, "");

const headers = {
  accept: "application/vnd.github+json",
  "user-agent": "kiteport-compat-agent",
  ...(process.env.GH_TOKEN ? { authorization: `Bearer ${process.env.GH_TOKEN}` } : {}),
};

const compare = (a, b) => {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  }
  return 0;
};

const response = await fetch("https://api.github.com/repos/pingdotgg/t3code/releases?per_page=50", {
  headers,
});
if (!response.ok) {
  console.error(`GitHub release lookup failed: HTTP ${response.status}`);
  process.exit(1);
}
const releases = await response.json();
const stable = releases
  .filter((release) => !release.draft && !release.prerelease)
  .map((release) => /^v(\d+\.\d+\.\d+)$/.exec(release.tag_name)?.[1])
  .filter((version) => version !== undefined);
const newest = stable.sort(compare).at(-1);

console.log(`Pinned upstream base: ${base}`);
console.log(
  `Newest stable upstream release: ${newest === undefined ? "none found" : `v${newest}`}`,
);
try {
  fs.rmSync("/tmp/kiteport-upstream-newer", { force: true });
} catch {}
if (newest !== undefined && compare(newest, baseVersion) > 0) {
  fs.writeFileSync("/tmp/kiteport-upstream-newer", `v${newest}\n`);
  console.log(`Newer stable upstream tag available: v${newest}`);
  if (process.argv.includes("--print-newer")) process.stdout.write(`v${newest}`);
} else if (process.argv.includes("--print-newer")) {
  process.stdout.write("");
}
