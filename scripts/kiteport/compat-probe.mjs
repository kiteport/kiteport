#!/usr/bin/env node
// Daily Claude Cloud compatibility probe: runs one tiny cloud session through Kiteport's client,
// compares response shapes and event types with the golden fixture, archives the session, and
// optionally checks mobile app versions. Refreshed mobile app artifacts are stored OUTSIDE the
// repo (KITEPORT_MOBILE_ARTIFACT_DIR, default ~/.kiteport/mobile-apps). Never prints tokens.
// Usage: node scripts/kiteport/compat-probe.mjs [--json] [--check-mobile]
// oxlint-disable t3code/namespace-node-imports -- CI helper script
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  ClaudeCloudClient,
  CloudStore,
  readOrCreateDeviceId,
} from "../../packages/claude-cloud/src/index.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const args = process.argv.slice(2);
const json = args.includes("--json");
const checkMobile = args.includes("--check-mobile");

const golden = JSON.parse(
  fs.readFileSync(
    path.join(root, "packages/claude-cloud/test/fixtures/golden-shapes.json"),
    "utf8",
  ),
);
const mobileFixture = JSON.parse(
  fs.readFileSync(
    path.join(root, "packages/claude-cloud/test/fixtures/mobile-app-versions.json"),
    "utf8",
  ),
);

const keys = (value) => (value && typeof value === "object" ? Object.keys(value).sort() : []);
const missing = (expected, actual) => (expected ?? []).filter((key) => !actual.includes(key));

const report = { ok: true, drift: [], sessionId: null, events: 0, requestCounts: {}, mobile: null };

function mobileArtifactDir() {
  const configured = process.env.KITEPORT_MOBILE_ARTIFACT_DIR?.trim();
  return configured && configured.length > 0
    ? path.resolve(configured)
    : path.join(os.homedir(), ".kiteport", "mobile-apps");
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

async function checkMobileVersionsAndArtifacts() {
  const artifactDir = mobileArtifactDir();
  fs.mkdirSync(artifactDir, { recursive: true });
  const manifestPath = path.join(artifactDir, "manifest.json");
  let manifest = { updatedAt: null, artifacts: [] };
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch {
    // first run
  }
  const checkedAt = new Date().toISOString();
  const mobile = {
    checkedAt,
    artifactDir,
    ios: null,
    iosFixtureVersion: mobileFixture.ios?.version ?? null,
    iosChanged: false,
    iosArtifact: null,
    android: mobileFixture.android?.version ?? null,
    androidFixtureVersion: mobileFixture.android?.version ?? null,
    androidArtifact: null,
  };

  // iOS: App Store metadata + IPA artifact outside the repo.
  try {
    const lookup = await fetch("https://itunes.apple.com/lookup?id=6473753684");
    if (!lookup.ok) throw new Error(`App Store lookup returned HTTP ${lookup.status}`);
    const body = await lookup.json();
    const result = body.results?.[0] ?? {};
    mobile.ios = typeof result.version === "string" ? result.version : null;
    if (mobile.ios === null) throw new Error("App Store lookup returned no version");
    writeJson(path.join(artifactDir, `ios-lookup-${mobile.ios}.json`), {
      checkedAt,
      source: "https://itunes.apple.com/lookup?id=6473753684",
      result: {
        trackId: result.trackId,
        bundleId: result.bundleId,
        version: result.version,
        releaseDate: result.releaseDate,
        currentVersionReleaseDate: result.currentVersionReleaseDate,
        minimumOsVersion: result.minimumOsVersion,
        fileSizeBytes: result.fileSizeBytes,
      },
    });
    if (mobile.iosFixtureVersion !== null && mobile.ios !== mobile.iosFixtureVersion) {
      mobile.iosChanged = true;
      report.drift.push(
        `iOS app version changed: fixture ${mobile.iosFixtureVersion} -> latest ${mobile.ios} (refresh fixture, then bump emulated version after the probe passes)`,
      );
    }
    const iosDir = path.join(artifactDir, "ios", mobile.ios);
    fs.mkdirSync(iosDir, { recursive: true });
    let ipaPath = path.join(iosDir, `Claude-${mobile.ios}.ipa`);
    const ipaSource =
      process.env.KITEPORT_IOS_IPA_URL?.trim() ||
      "https://decrypt.stream/api/v1/download/com.anthropic.claude?region=us";
    let artifact = {
      platform: "ios",
      version: mobile.ios,
      checkedAt,
      path: ipaPath,
      source: ipaSource,
      status: "pending-download",
    };
    const describeIpa = (file, status, extra = {}) => {
      const bytes = fs.statSync(file).size;
      const sha256 = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
      return { ...artifact, status, path: file, bytes, sha256, ...extra };
    };
    if (fs.existsSync(ipaPath)) {
      artifact = describeIpa(ipaPath, "present");
    } else {
      try {
        const download = await fetch(ipaSource, {
          redirect: "follow",
          headers: {
            "user-agent":
              "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/142.0 Safari/537.36",
          },
        });
        if (download.ok) {
          const buffer = Buffer.from(await download.arrayBuffer());
          const disposition = download.headers.get("content-disposition") ?? "";
          const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
          const filename = encoded ? decodeURIComponent(encoded) : "";
          const mirrorVersion = /_(\d+\.\d+\.\d+)_/.exec(filename)?.[1];
          const targetVersion = mirrorVersion ?? mobile.ios;
          const targetDir = path.join(artifactDir, "ios", targetVersion);
          fs.mkdirSync(targetDir, { recursive: true });
          ipaPath = path.join(targetDir, `Claude-${targetVersion}.ipa`);
          fs.writeFileSync(ipaPath, buffer);
          artifact = {
            ...artifact,
            version: targetVersion,
            mirrorVersion: targetVersion,
            appStoreVersion: mobile.ios,
          };
          artifact = describeIpa(ipaPath, "downloaded", { downloadedBytes: buffer.byteLength });
        } else {
          artifact = { ...artifact, status: `download-failed-http-${download.status}` };
        }
      } catch (error) {
        artifact = {
          ...artifact,
          status: `download-failed: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }
    manifest.artifacts = [
      ...(manifest.artifacts ?? []).filter(
        (entry) => !(entry.platform === "ios" && entry.version === artifact.version),
      ),
      artifact,
    ];
    mobile.iosArtifact = artifact;
  } catch (error) {
    report.drift.push(
      `iOS mobile check failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // Android: optional APK refresh (never written inside the repo). goopdl is preferred because it
  // fetches the split APK set; apkeep only fetches the base APK and needs a Play auth token.
  try {
    const androidDir = path.join(artifactDir, "android", mobile.android ?? "latest");
    const artifact = {
      platform: "android",
      version: mobile.android,
      checkedAt,
      path: androidDir,
      source: "Google Play (com.anthropic.claude)",
      status: "pending-download",
    };
    const apkFiles = () =>
      fs.existsSync(androidDir)
        ? fs
            .readdirSync(androidDir)
            .filter((name) => name.endsWith(".apk"))
            .sort()
            .map((name) => {
              const file = path.join(androidDir, name);
              const bytes = fs.statSync(file).size;
              const sha256 = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
              return { name, bytes, sha256 };
            })
        : [];
    const androidArtifactsPresent = apkFiles().length > 0;
    if (androidArtifactsPresent) {
      artifact.status = "present";
      artifact.files = apkFiles();
    } else if (process.env.KITEPORT_DOWNLOAD_ANDROID_APK === "1") {
      fs.mkdirSync(androidDir, { recursive: true });
      const hasGoopdl = spawnSync("goopdl", ["--help"], { encoding: "utf8" }).status === 0;
      if (hasGoopdl) {
        const downloaded = spawnSync(
          "goopdl",
          ["download", "com.anthropic.claude", "--splits", "-o", androidDir],
          { encoding: "utf8", timeout: 300_000 },
        );
        artifact.status =
          downloaded.status === 0 ? "downloaded" : `download-failed-exit-${downloaded.status}`;
        artifact.source =
          "Google Play (com.anthropic.claude) via goopdl (base + split APKs; anonymous Aurora dispenser)";
      } else {
        const hasApkeep = spawnSync("apkeep", ["--version"], { encoding: "utf8" }).status === 0;
        if (!hasApkeep) {
          artifact.status = "pending-download-no-downloader";
        } else {
          // apkeep 1.1+ requires a Play auth token (or email/AAS token) and --accept-tos.
          let authToken = process.env.KITEPORT_GOOGLE_PLAY_AUTH_TOKEN?.trim() ?? "";
          if (authToken.length === 0) {
            try {
              const dispensed = await fetch("https://auroraoss.com/api/auth", {
                headers: { "user-agent": "com.aurora.store" },
              });
              if (dispensed.ok) {
                const body = await dispensed.json();
                if (typeof body.auth === "string") authToken = body.auth;
              }
            } catch {
              // apkeep reports the missing credentials below
            }
          }
          const apkeepArgs = [
            "-a",
            "com.anthropic.claude",
            "-d",
            "google-play",
            "--accept-tos",
            "-r",
            "1",
          ];
          if (authToken.length > 0) apkeepArgs.push("--auth-token", authToken);
          apkeepArgs.push(androidDir);
          const downloaded = spawnSync("apkeep", apkeepArgs, {
            encoding: "utf8",
            timeout: 300_000,
          });
          artifact.status =
            downloaded.status === 0
              ? "downloaded-base-only"
              : `download-failed-exit-${downloaded.status}`;
          artifact.source =
            "Google Play (com.anthropic.claude) via apkeep + Aurora dispenser (base APK only; use goopdl for split APKs)";
        }
      }
      if (apkFiles().length > 0) artifact.files = apkFiles();
    }
    manifest.artifacts = [
      ...(manifest.artifacts ?? []).filter((entry) => entry.platform !== "android"),
      artifact,
    ];
    mobile.androidArtifact = artifact;
  } catch (error) {
    mobile.androidArtifact = { platform: "android", status: `check-failed: ${String(error)}` };
  }

  manifest.updatedAt = checkedAt;
  writeJson(manifestPath, manifest);
  return mobile;
}

if (checkMobile) {
  report.mobile = await checkMobileVersionsAndArtifacts();
} else {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kiteport-compat-"));
  const store = new CloudStore({ path: path.join(home, "state.sqlite") });
  const client = new ClaudeCloudClient({
    homeDir: home,
    deviceId: readOrCreateDeviceId(home),
    store,
    transport: process.env.KITEPORT_TRANSPORT ?? "auto",
  });
  try {
    const environments = await client.listEnvironments();
    const goldenEnvKeys = golden.environments ?? [];
    const envDrift = missing(goldenEnvKeys, keys(environments[0]));
    if (goldenEnvKeys.length > 0 && environments.length > 0 && envDrift.length > 0) {
      report.drift.push(`environment fields missing: ${envDrift.join(", ")}`);
    }
    const environment = environments.find((entry) => !entry.archived);
    if (environment === undefined) throw new Error("no active Claude cloud environment");
    const session = await client.createSession({
      environmentId: environment.id,
      model: "claude-sonnet-5-5",
      title: "Kiteport compatibility probe",
      tags: ["kiteport", "compat-probe"],
    });
    report.sessionId = session.id;
    const sessionDrift = missing(golden.session ?? [], keys(session.raw));
    if ((golden.session ?? []).length > 0 && sessionDrift.length > 0) {
      report.drift.push(`session fields missing: ${sessionDrift.join(", ")}`);
    }
    await client.sendUserMessage(session.id, "Reply with exactly one word: pong");
    const deadline = Date.now() + 90_000;
    let cursor = 0;
    const seenTypes = new Set();
    let settled = false;
    while (Date.now() < deadline && !settled) {
      const page = await client.fetchEvents(session.id, cursor, { limit: 200 });
      for (const event of page.events) {
        const seq = Number(event.sequenceNum);
        if (!Number.isFinite(seq) || seq <= cursor) continue;
        cursor = seq;
        seenTypes.add(event.eventType);
        report.events += 1;
        if (event.eventType === "result") settled = true;
      }
      if (page.events.length === 0) await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    if (!settled) {
      report.ok = false;
      report.drift.push("turn did not produce a result event within 90s");
    }
    for (const essential of golden.essentialEventTypes ?? []) {
      if (!seenTypes.has(essential)) report.drift.push(`event type missing: ${essential}`);
    }
    await client.archiveSession(session.id).catch(() => undefined);
    report.requestCounts = client.stats().byLabel;
  } catch (error) {
    report.ok = false;
    report.drift.push(error instanceof Error ? error.message : String(error));
  } finally {
    client.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

if (report.drift.length > 0) report.ok = false;
if (json) console.log(JSON.stringify(report, null, 2));
else {
  console.log(report.ok ? "compat probe: ok" : "compat probe: drift detected");
  for (const item of report.drift) console.log(`  - ${item}`);
}
process.exitCode = report.ok ? 0 : 2;
