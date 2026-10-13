const fs = require("node:fs");
const path = require("node:path");
const { renameAtomicFile } = require("./atomic-file.cjs");
const { runtimeBundlePaths } = require("./runtime-command.cjs");
const { verifyInstalledPayload } = require("./install-integrity.cjs");

function validateRuntimeBundle(runtimeRoot, { version, platform, arch, buildId, bundleId }) {
  const manifestPath = path.join(runtimeRoot, "manifest.json");
  if (!fs.existsSync(manifestPath)) throw new Error(`Runtime manifest is missing: ${manifestPath}`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (manifest.schemaVersion !== 1
    || manifest.appVersion !== version
    || manifest.platform !== platform
    || manifest.arch !== arch
    || !/^[a-f0-9]{64}$/.test(manifest.buildId)
    || !/^[a-f0-9]{64}$/.test(manifest.bundleId)
    || (buildId && manifest.buildId !== buildId)
    || (bundleId && manifest.bundleId !== bundleId)) {
    throw new Error(
      `Runtime bundle identity mismatch: expected ${version} ${platform}/${arch}, received ${JSON.stringify(manifest)}`,
    );
  }
  const paths = runtimeBundlePaths(runtimeRoot, platform);
  for (const required of [paths.executable, paths.entrypoint, path.join(runtimeRoot, "app", "browser-helper.cjs")]) {
    if (!fs.existsSync(required) || !fs.statSync(required).isFile()) {
      throw new Error(`Runtime bundle file is missing: ${required}`);
    }
  }
  if (platform !== "win32" && (fs.statSync(paths.executable).mode & 0o111) === 0) {
    throw new Error(`Bundled Bun runtime is not executable: ${paths.executable}`);
  }
  return paths.runtimeRoot;
}

function ensurePackagedRuntime({ app, coreHome, resourcesPath, allowMaterialization = true,
  onCleanupWarning = detail => process.emitWarning(JSON.stringify(detail), {
    code: "runtime_backup_cleanup_deferred",
  }) }) {
  if (!app.isPackaged) return null;
  const identity = {
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
  };
  const source = path.join(resourcesPath, "runtime");
  validateRuntimeBundle(source, identity);
  const sourceManifest = JSON.parse(fs.readFileSync(path.join(source, "manifest.json"), "utf8"));
  const expectedIdentity = {
    ...identity,
    buildId: sourceManifest.buildId,
    bundleId: sourceManifest.bundleId,
  };
  const versionsRoot = path.join(coreHome, "versions");
  const destination = path.join(
    versionsRoot,
    `${identity.version}-${identity.platform}-${identity.arch}`,
  );
  if (!allowMaterialization) {
    validateRuntimeBundle(destination, expectedIdentity);
    if (!fs.readFileSync(path.join(source, "manifest.json")).equals(
      fs.readFileSync(path.join(destination, "manifest.json")))) {
      throw new Error("Recovery dependency requires an already materialized identical runtime");
    }
    // Matching manifests do not establish that the prepared runtime bytes match.
    // This passive path must reject divergence without repairing or materializing it.
    verifyInstalledPayload({ payloadRoot: source, installedRoot: destination });
    return destination;
  }
  if (fs.existsSync(destination)) {
    let existingRuntimeRoot = null;
    try {
      existingRuntimeRoot = validateRuntimeBundle(destination, expectedIdentity);
    } catch {
      // A terminated installer or external cleanup can leave a version directory present but
      // incomplete. Rebuild the launcher-owned bundle transactionally from the signed package.
    }
    if (existingRuntimeRoot) {
      // A matching identity with divergent bytes is not permission to replace it.
      // Keep this check outside the legacy materialization fallback.
      verifyInstalledPayload({ payloadRoot: source, installedRoot: existingRuntimeRoot });
      return existingRuntimeRoot;
    }
  }

  // Reject incomplete UI payloads before creating or replacing a runtime directory.
  // Reuse keeps its byte-integrity rejection outside this materialization branch.
  for (const filename of ["index.html", "app.js", "styles.css", "tool-view.js",
    "mission-state.js", "approval-state.js"]) {
    const assetPath = path.join(source, "app", "workbench", filename);
    if (!fs.existsSync(assetPath) || !fs.statSync(assetPath).isFile()) {
      throw new Error(`Runtime Workbench file is missing: ${assetPath}`);
    }
  }
  fs.mkdirSync(versionsRoot, { recursive: true, mode: 0o700 });
  const temporary = `${destination}.tmp-${process.pid}-${Date.now()}`;
  const previous = `${destination}.previous-${process.pid}-${Date.now()}`;
  let previousMoved = false;
  let materializationFailed = false;
  let materializationError;
  try {
    fs.cpSync(source, temporary, { recursive: true, errorOnExist: true, force: false });
    validateRuntimeBundle(temporary, expectedIdentity);
    // Identity alone cannot establish copied payload integrity. Reject before cutover.
    verifyInstalledPayload({ payloadRoot: source, installedRoot: temporary });
    if (fs.existsSync(destination)) {
      renameAtomicFile(destination, previous);
      previousMoved = true;
    }
    try {
      renameAtomicFile(temporary, destination);
      validateRuntimeBundle(destination, expectedIdentity);
      verifyInstalledPayload({ payloadRoot: source, installedRoot: destination });
    } catch (error) {
      fs.rmSync(destination, { recursive: true, force: true });
      if (previousMoved) {
        try {
          renameAtomicFile(previous, destination);
          previousMoved = false;
        } catch (restoreError) {
          throw new Error(
            `Runtime replacement failed: ${error instanceof Error ? error.message : String(error)}`
            + `; previous runtime restoration failed: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`,
          );
        }
      }
      throw error;
    }
    if (previousMoved) {
      try {
        fs.rmSync(previous, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        previousMoved = false;
      } catch (error) {
        // The new payload is committed. A busy obsolete backup is not a failed
        // cutover and must not trigger restoration of the user's CLI route.
        // Node's documented retryable removal errors only; other failures stay explicit.
        if (!["EBUSY", "EMFILE", "ENFILE", "ENOTEMPTY", "EPERM"].includes(error?.code)) throw error;
        verifyInstalledPayload({ payloadRoot: source, installedRoot: destination });
        onCleanupWarning({ code: "runtime_backup_cleanup_deferred", path: previous,
          runtimeRoot: destination, fsCode: error.code });
      }
    }
  } catch (error) {
    materializationFailed = true;
    materializationError = error;
    throw error;
  } finally {
    try {
      fs.rmSync(temporary, { recursive: true, force: true });
      if (previousMoved && fs.existsSync(previous) && !fs.existsSync(destination)) {
        renameAtomicFile(previous, destination);
        previousMoved = false;
      }
    } catch (cleanupError) {
      if (materializationFailed) {
        throw new AggregateError([materializationError, cleanupError],
          "Runtime materialization failed and cleanup also failed", { cause: materializationError });
      }
      throw cleanupError;
    }
  }
  try { fs.chmodSync(destination, 0o700); } catch {}
  return validateRuntimeBundle(destination, expectedIdentity);
}

module.exports = {
  ensurePackagedRuntime,
  validateRuntimeBundle,
};
