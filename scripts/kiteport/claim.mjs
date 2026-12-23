#!/usr/bin/env node
// Cross-worktree claim for shared resources on one Mac (live Claude account requests, the full
// check:changed suite, the single desktop app). Claims are atomic mkdir directories under
// ~/.kiteport/locks (override with KITEPORT_LOCK_DIR), so every git worktree sees the same slots.
// Waits by default, records the owner (pid, host, command, cwd, time) and clears stale locks from
// dead processes. Usage:
//   node scripts/kiteport/claim.mjs <name> [--slots N] [--timeout SECONDS] [--no-wait] -- <command> [args...]
//   node scripts/kiteport/claim.mjs status
// Known names: claude-live (1 slot), check-changed (2 slots), desktop-app (1 slot). Other names
// default to 1 slot. --timeout 0 waits forever; default timeout is 3600 seconds.
// oxlint-disable t3code/namespace-node-imports -- standalone lock helper
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_SLOTS = { "claude-live": 1, "check-changed": 2, "desktop-app": 1 };
const DEFAULT_TIMEOUT_SECONDS = 3600;
const STALE_AGE_MS = 6 * 60 * 60 * 1000;
const MISSING_OWNER_GRACE_MS = 60 * 1000;
const MAX_POLL_MS = 400;
const OWNER_FILE = "owner.json";
const EXIT_TIMEOUT = 75;
const EXIT_USAGE = 2;

const lockRoot =
  process.env.KITEPORT_LOCK_DIR?.trim() || path.join(os.homedir(), ".kiteport", "locks");

function usage(message) {
  if (message) console.error(`claim: ${message}`);
  console.error(
    "Usage: node scripts/kiteport/claim.mjs <name> [--slots N] [--timeout SECONDS] [--no-wait] -- <command> [args...]\n" +
      "       node scripts/kiteport/claim.mjs status",
  );
  process.exit(EXIT_USAGE);
}

function slotDir(name, slot) {
  return path.join(lockRoot, `${name}.${slot}.lock`);
}

function readOwner(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, OWNER_FILE), "utf8"));
  } catch {
    return undefined;
  }
}

function ageMs(dir, owner) {
  const started = owner?.startedAt === undefined ? Number.NaN : Date.parse(owner.startedAt);
  if (Number.isFinite(started)) return Date.now() - started;
  try {
    return Date.now() - fs.statSync(dir).mtimeMs;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function ownerIsAlive(dir, owner) {
  if (owner === undefined) {
    return ageMs(dir, undefined) < MISSING_OWNER_GRACE_MS;
  }
  if (typeof owner.pid === "number" && owner.host === os.hostname()) {
    try {
      process.kill(owner.pid, 0);
    } catch (error) {
      if (error?.code === "ESRCH") return false;
    }
  }
  return ageMs(dir, owner) < STALE_AGE_MS;
}

function reclaimIfStale(dir) {
  let exists = true;
  try {
    fs.statSync(dir);
  } catch {
    exists = false;
  }
  if (!exists) return true;
  const owner = readOwner(dir);
  if (ownerIsAlive(dir, owner)) return false;
  const trash = `${dir}.stale-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    fs.renameSync(dir, trash);
    fs.rmSync(trash, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

function tryAcquireSlot(dir, owner) {
  fs.mkdirSync(lockRoot, { recursive: true });
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, OWNER_FILE), `${JSON.stringify(owner, null, 2)}\n`);
      return true;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      if (!reclaimIfStale(dir)) return false;
    }
  }
  return false;
}

function tryAcquire(name, slots, baseOwner) {
  for (let slot = 0; slot < slots; slot += 1) {
    const dir = slotDir(name, slot);
    const owner = { ...baseOwner, slot };
    if (tryAcquireSlot(dir, owner)) return { dir, slot };
  }
  return undefined;
}

function describeHolders(name, slots) {
  const held = [];
  for (let slot = 0; slot < slots; slot += 1) {
    const dir = slotDir(name, slot);
    if (!fs.existsSync(dir)) continue;
    const owner = readOwner(dir);
    held.push(
      owner === undefined
        ? `slot ${slot}: (owner unknown)`
        : `slot ${slot}: pid ${owner.pid ?? "?"} ${owner.command ?? ""}`.trim(),
    );
  }
  return held.length > 0 ? held.join("; ") : "slots busy";
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, Math.floor(ms)));
}

function printStatus() {
  let entries = [];
  try {
    entries = fs
      .readdirSync(lockRoot)
      .filter((entry) => entry.endsWith(".lock"))
      .sort();
  } catch {
    entries = [];
  }
  if (entries.length === 0) {
    console.log(`No active claims in ${lockRoot}.`);
    return;
  }
  for (const entry of entries) {
    const dir = path.join(lockRoot, entry);
    const owner = readOwner(dir);
    const state = ownerIsAlive(dir, owner) ? "held" : "stale";
    console.log(
      `${entry} [${state}]: ${owner === undefined ? "(owner unknown)" : `pid ${owner.pid} on ${owner.host} since ${owner.startedAt}: ${owner.command}`}`,
    );
  }
}

function parseArgs(argv) {
  const name = argv[0];
  if (name === undefined || name === "status") usage();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) usage(`invalid claim name '${name}'`);
  let slots;
  let timeoutSeconds = DEFAULT_TIMEOUT_SECONDS;
  let noWait = false;
  let index = 1;
  while (index < argv.length) {
    const arg = argv[index];
    if (arg === "--") {
      index += 1;
      break;
    }
    if (arg === "--no-wait") {
      noWait = true;
      index += 1;
      continue;
    }
    if (arg === "--slots" || arg.startsWith("--slots=")) {
      let raw;
      if (arg === "--slots") {
        index += 1;
        raw = argv[index];
        if (raw === undefined) usage("--slots needs a value");
      } else {
        raw = arg.slice("--slots=".length);
      }
      slots = Number(raw);
      index += 1;
      continue;
    }
    if (arg === "--timeout" || arg.startsWith("--timeout=")) {
      let raw;
      if (arg === "--timeout") {
        index += 1;
        raw = argv[index];
        if (raw === undefined) usage("--timeout needs a value");
      } else {
        raw = arg.slice("--timeout=".length);
      }
      timeoutSeconds = Number(raw);
      index += 1;
      continue;
    }
    usage(`unknown option '${arg}'`);
  }
  const command = argv.slice(index);
  if (command.length === 0) usage("missing command after --");
  if (slots === undefined) slots = DEFAULT_SLOTS[name] ?? 1;
  if (!Number.isInteger(slots) || slots < 1) usage("--slots must be a positive integer");
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 0) {
    usage("--timeout must be a non-negative number of seconds");
  }
  return { name, slots, timeoutSeconds, noWait, command };
}

if (process.argv[2] === "status") {
  printStatus();
  process.exit(0);
}

const { name, slots, timeoutSeconds, noWait, command } = parseArgs(process.argv.slice(2));
const baseOwner = {
  pid: process.pid,
  host: os.hostname(),
  lock: name,
  startedAt: new Date().toISOString(),
  cwd: process.cwd(),
  command: command.map((part) => (/\s/.test(part) ? JSON.stringify(part) : part)).join(" "),
};
const deadline = noWait
  ? Date.now()
  : timeoutSeconds === 0
    ? Number.POSITIVE_INFINITY
    : Date.now() + timeoutSeconds * 1000;

let acquired;
let announced = false;
for (;;) {
  acquired = tryAcquire(name, slots, baseOwner);
  if (acquired !== undefined) break;
  if (noWait || Date.now() >= deadline) {
    console.error(
      `claim: timed out waiting for ${name} (${slots} slot${slots === 1 ? "" : "s"}): ${describeHolders(name, slots)}`,
    );
    process.exit(EXIT_TIMEOUT);
  }
  if (!announced) {
    console.error(
      `claim: waiting for ${name} (${slots} slot${slots === 1 ? "" : "s"}): ${describeHolders(name, slots)}`,
    );
    announced = true;
  }
  const remaining =
    deadline === Number.POSITIVE_INFINITY ? MAX_POLL_MS : Math.max(0, deadline - Date.now());
  sleepSync(Math.min(MAX_POLL_MS, remaining, 150 + Math.floor(Math.random() * 250)) || 1);
}

let released = false;
function release() {
  if (released) return;
  released = true;
  fs.rmSync(acquired.dir, { recursive: true, force: true });
}
process.on("exit", release);

const child = spawn(command[0], command.slice(1), { stdio: "inherit", env: process.env });
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  });
}

const result = await new Promise((resolve) => {
  let settled = false;
  const finish = (value) => {
    if (settled) return;
    settled = true;
    resolve(value);
  };
  child.on("error", (error) => {
    console.error(`claim: could not start '${command[0]}': ${error.message}`);
    finish(127);
  });
  child.on("exit", (code, signal) => {
    if (code !== null) return finish(code);
    const signalNumber = signal === null ? 0 : (os.constants.signals[signal] ?? 0);
    finish(128 + signalNumber);
  });
});
release();
process.exitCode = result;
