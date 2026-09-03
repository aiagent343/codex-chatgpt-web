const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { getPath7za } = require("app-builder-lib/out/toolsets/7zip");
const {
  assertArchiveOnlyReleaseEvidence,
  assertFormalInvariantUnchanged,
  assertFormalSnapshotHealthy,
  captureWindowsFormalInvariantSnapshot,
  planWindowsFreshGate,
} = require("../electron/windows-release-integrity.cjs");

const launcherRoot = path.resolve(__dirname, "..");
const artifactsDirectory = path.join(launcherRoot, "artifacts");
const launcherManifest = JSON.parse(
  fs.readFileSync(path.join(launcherRoot, "package.json"), "utf8"),
);
const expectedVersion = launcherManifest.version;
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-package-smoke-"));
const markerPath = path.join(scratch, "ready.json");
const coreHome = path.join(scratch, "core-home");

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd || scratch,
    env: options.env || process.env,
    encoding: "utf8",
    timeout: options.timeout || 45_000,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${command} failed with status ${result.status}: ${result.stderr?.trim() || result.stdout?.trim() || "no output"}`,
    );
  }
}

function artifact(pattern, label) {
  const matches = fs.readdirSync(artifactsDirectory)
    .filter((name) => pattern.test(name))
    .sort();
  if (matches.length !== 1) {
    throw new Error(`Expected exactly one ${label} in ${artifactsDirectory}; found ${matches.join(", ") || "none"}`);
  }
  return path.join(artifactsDirectory, matches[0]);
}

function smokeEnvironment() {
  return {
    ...process.env,
    CODEX_WEB_GPT_LAUNCHER_DATA_DIR: path.join(scratch, "launcher-data"),
    CODEX_CHATGPT_WEB_HOME: coreHome,
    CODEX_HOME: path.join(scratch, "codex-home"),
    CODEX_WEB_GPT_SMOKE_FILE: markerPath,
  };
}

async function main() {
let formalSnapshot = null;
let windowsArchiveExtracted = false;
try {
  let executable;
  let command;
  let args;
  const env = smokeEnvironment();

  if (process.platform === "darwin") {
    const archive = artifact(/-mac-(?:arm64|x64)\.zip$/, "macOS launcher archive");
    const stage = path.join(scratch, "stage");
    fs.mkdirSync(stage);
    run("ditto", ["-x", "-k", archive, stage]);
    executable = path.join(stage, "Codex Web GPT.app", "Contents", "MacOS", "Codex Web GPT");
    command = executable;
    args = ["--launcher-smoke-test"];
  } else if (process.platform === "linux") {
    executable = artifact(/-linux-x64\.AppImage$/, "Linux AppImage");
    fs.chmodSync(executable, 0o755);
    command = "xvfb-run";
    args = ["-a", executable, "--launcher-smoke-test"];
    env.APPIMAGE_EXTRACT_AND_RUN = "1";
  } else if (process.platform === "win32") {
    formalSnapshot = await captureWindowsFormalInvariantSnapshot({
      version: expectedVersion,
      displayName: launcherManifest.build.productName,
    });
    assertFormalSnapshotHealthy(formalSnapshot);
    planWindowsFreshGate({
      mode: "archive_only",
      installerExecutionRequested: false,
      formal: { present: formalSnapshot.formalPresent },
      candidate: { appId: launcherManifest.build.appId },
    });
    const installer = artifact(/-win-x64\.exe$/, "Windows installer");
    const stage = path.join(scratch, "win-unpacked");
    fs.mkdirSync(stage);
    const sevenZip = await getPath7za();
    run(sevenZip, ["x", "-bd", installer, `-o${stage}`, "-y"], { timeout: 120_000 });
    windowsArchiveExtracted = true;
    executable = path.join(stage, `${launcherManifest.build.executableName}.exe`);
    command = executable;
    args = ["--launcher-smoke-test"];
  } else {
    throw new Error(`Unsupported package smoke platform: ${process.platform}`);
  }

  if (!fs.existsSync(executable)) throw new Error(`Packaged launcher executable is missing: ${executable}`);
  run(command, args, { env });
  if (!fs.existsSync(markerPath)) throw new Error("Packaged launcher did not write its readiness marker");
  const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
  if (marker.ok !== true
    || marker.packaged !== true
    || marker.runtimeVerified !== true
    || marker.version !== expectedVersion
    || marker.platform !== process.platform) {
    throw new Error(`Unexpected packaged launcher marker: ${JSON.stringify(marker)}`);
  }
  const installedRuntime = path.join(
    coreHome,
    "versions",
    `${expectedVersion}-${process.platform}-${process.arch}`,
  );
  const installedManifest = JSON.parse(
    fs.readFileSync(path.join(installedRuntime, "manifest.json"), "utf8"),
  );
  if (installedManifest.appVersion !== expectedVersion
    || installedManifest.platform !== process.platform
    || installedManifest.arch !== process.arch
    || !/^[a-f0-9]{64}$/.test(installedManifest.buildId)
    || !/^[a-f0-9]{64}$/.test(installedManifest.bundleId)) {
    throw new Error(`Packaged launcher installed the wrong durable runtime: ${JSON.stringify(installedManifest)}`);
  }
  if (process.platform === "win32") {
    assertArchiveOnlyReleaseEvidence({
      scope: "packaged_smoke",
      archiveExtracted: windowsArchiveExtracted,
      packagedLauncherSmoke: true,
      installerDispatchCount: 0,
    });
  }
  process.stdout.write(`PACKAGED_LAUNCHER_SMOKE_OK ${process.platform}/${process.arch}\n`);
} finally {
  if (formalSnapshot) {
    const formalSnapshotAfter = await captureWindowsFormalInvariantSnapshot({
      version: expectedVersion,
      displayName: launcherManifest.build.productName,
    });
    assertFormalInvariantUnchanged(formalSnapshot, formalSnapshotAfter);
  }
  // Electron, signing helpers, and virus scanners can briefly retain handles
  // after the packaged launcher exits on Windows. Keep cleanup bounded while
  // tolerating that transient EBUSY/EPERM race.
  fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
}

void main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack || error.message : String(error)}\n`);
  process.exitCode = 1;
});
