#!/usr/bin/env node
// Fails when an upstream file outside the allowed lists in docs/upstream-sync.md differs from the
// pinned upstream base tag. Context-key renames (Effect Context tags "t3/..." -> "kiteport/...")
// are allowed across apps/server because renaming the server package changes their expected keys.
// Usage: node scripts/kiteport/check-upstream-diff.mjs [base-ref]
// oxlint-disable t3code/namespace-node-imports -- CI helper script
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const policy = JSON.parse(
  fs.readFileSync(path.join(root, "scripts/kiteport/upstream-policy.json"), "utf8"),
);
const base = process.argv[2] ?? policy.baseTag;

const { t3codeBase } = JSON.parse(
  fs.readFileSync(path.join(root, "apps/server/package.json"), "utf8"),
);
if (`v${t3codeBase}` !== policy.baseTag) {
  console.error(
    `apps/server/package.json t3codeBase (${t3codeBase}) does not match upstream-policy.json baseTag (${policy.baseTag}).`,
  );
  process.exit(1);
}

const git = (args) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

// A bump is a merge of the tag. A squash merge has the same files but leaves the tag out of the
// history, and the next bump then conflicts with all of upstream.
try {
  execFileSync("git", ["merge-base", "--is-ancestor", base, "HEAD"], {
    cwd: root,
    stdio: "ignore",
  });
} catch {
  console.error(
    `${base} is not in the history of HEAD. Land a bump as in docs/upstream-sync.md ("Landing a bump").`,
  );
  process.exit(1);
}

// Upstream's workflows need its runners and secrets, so only Kiteport's own may start by themselves.
const workflows = path.join(root, ".github/workflows");
const active = fs.readdirSync(workflows).filter((name) => {
  if (!/\.ya?ml$/.test(name) || name.startsWith("kiteport-")) return false;
  const block = /^(?:on|"on"|'on'):[ \t]*(?:#.*)?\n((?:[ \t#].*\n|\n)*)/m.exec(
    fs.readFileSync(path.join(workflows, name), "utf8"),
  )?.[1];
  const triggers = block?.match(/^ {2}(?! )[^\s:#]+/gm)?.map((trigger) => trigger.trim()) ?? [];
  // An unusual spelling, such as `on: push`, counts as active too.
  return (
    triggers.length === 0 ||
    triggers.some((trigger) => !["workflow_dispatch", "workflow_call"].includes(trigger))
  );
});
if (active.length > 0) {
  console.error(
    "These upstream workflows start by themselves. Leave them only `workflow_dispatch`:",
  );
  for (const name of active) console.error(`  - .github/workflows/${name}`);
  process.exit(1);
}

const changed = git(["diff", "--name-only", `${base}..HEAD`])
  .split("\n")
  .map((line) => line.trim())
  .filter((line) => line.length > 0);

const owned = (file) =>
  policy.ownedPaths.includes(file) ||
  policy.ownedPrefixes.some((prefix) => file.startsWith(prefix));
const touched = new Set(policy.touched);

function contextKeyOnly(file) {
  if (!policy.contextKeyRenameRoots.some((prefix) => file.startsWith(prefix))) return false;
  const diff = git(["diff", "--unified=0", `${base}..HEAD`, "--", file]);
  const linePattern = new RegExp(policy.contextKeyRenameLine);
  const changedLines = diff
    .split("\n")
    .filter((line) => /^[+-]/.test(line) && !/^(\+\+\+|---)/.test(line));
  return changedLines.length > 0 && changedLines.every((line) => linePattern.test(line));
}

const violations = [];
const allowed = [];
for (const file of changed) {
  if (file.startsWith("docs/research/")) continue;
  if (touched.has(file) || owned(file) || contextKeyOnly(file)) {
    allowed.push(file);
    continue;
  }
  violations.push(file);
}

if (violations.length > 0) {
  console.error(`Kiteport upstream diff check failed against ${base}.`);
  console.error(
    "These upstream files differ but are not in docs/upstream-sync.md / upstream-policy.json:",
  );
  for (const file of violations) console.error(`  - ${file}`);
  console.error(
    "Add each file to the touched list (and document why), or move the change into owned files.",
  );
  process.exit(1);
}

console.log(
  `Kiteport upstream diff check passed against ${base}: ${allowed.length} changed upstream/owned file(s) within policy.`,
);
