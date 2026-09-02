const fs = require("node:fs");
const path = require("node:path");
const { buildFileIndex, verifyInstalledPayload } = require("./install-integrity.cjs");

class WindowsInstallMaterializationError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = "WindowsInstallMaterializationError";
    this.code = code;
    this.details = details;
  }
}

function fail(code, message, details = null) {
  throw new WindowsInstallMaterializationError(code, message, details);
}

function requiredDirectory(value, label, { mustExist }) {
  if (typeof value !== "string" || !value.trim()) fail("invalid_materialization_contract", `${label} is required`);
  const resolved = path.resolve(value.trim());
  if (mustExist) {
    let stat;
    try {
      stat = fs.lstatSync(resolved);
    } catch (error) {
      fail("materialization_source_missing", `${label} does not exist: ${resolved}`, {
        cause: error instanceof Error ? error.message : String(error),
      });
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      fail("materialization_source_invalid", `${label} must be a real directory: ${resolved}`);
    }
  }
  return resolved;
}

function assertDistinctPaths(records) {
  const seen = new Map();
  for (const [label, value] of records) {
    const key = value.toLocaleLowerCase("en-US");
    if (seen.has(key)) {
      fail("materialization_path_overlap", `${label} overlaps ${seen.get(key)}: ${value}`);
    }
    seen.set(key, label);
  }
}

function ensureRegularFile(filePath, label) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    fail("materialization_extra_missing", `${label} is missing: ${filePath}`, {
      cause: error instanceof Error ? error.message : String(error),
    });
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    fail("materialization_extra_invalid", `${label} must be a regular file: ${filePath}`);
  }
}

function materializeStagedPayload({
  payloadRoot,
  installerOutputRoot,
  stagedRoot,
  requiredRelativePaths = [],
  allowedInstalledExtras = [],
  expectedInstalledExtraSha256 = {},
}) {
  const payload = requiredDirectory(payloadRoot, "payloadRoot", { mustExist: true });
  const installerOutput = requiredDirectory(installerOutputRoot, "installerOutputRoot", { mustExist: true });
  const staged = requiredDirectory(stagedRoot, "stagedRoot", { mustExist: false });
  assertDistinctPaths([
    ["payloadRoot", payload],
    ["installerOutputRoot", installerOutput],
    ["stagedRoot", staged],
  ]);
  if (fs.existsSync(staged)) {
    fail("materialization_stage_exists", `Refusing to reuse a materialization stage: ${staged}`);
  }

  const payloadIndex = buildFileIndex(payload);
  const extras = allowedInstalledExtras.map(relativePath => {
    const normalized = String(relativePath).split("\\").join("/");
    const segments = normalized.split("/");
    if (!normalized || normalized.startsWith("/") || segments.includes("") || segments.includes("..")) {
      fail("invalid_materialization_contract", `Invalid allowed installed extra: ${relativePath}`);
    }
    const source = path.join(installerOutput, ...segments);
    ensureRegularFile(source, `allowedInstalledExtras[${relativePath}]`);
    return Object.freeze({ normalized, source });
  });
  fs.mkdirSync(staged, { recursive: false });
  for (const record of payloadIndex) {
    const source = path.join(payload, ...record.relativePath.split("/"));
    const destination = path.join(staged, ...record.relativePath.split("/"));
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
  }
  for (const { normalized, source } of extras) {
    const destination = path.join(staged, ...normalized.split("/"));
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
  }

  const verification = verifyInstalledPayload({
    payloadRoot: payload,
    installedRoot: staged,
    requiredRelativePaths,
    allowedInstalledExtras,
    expectedInstalledExtraSha256,
  });
  return Object.freeze({
    ok: true,
    stagedRoot: staged,
    copiedPayloadFiles: payloadIndex.length,
    verification,
  });
}

function activateStagedPayload({
  payloadRoot,
  stagedRoot,
  installedRoot,
  displacedRoot,
  requiredRelativePaths = [],
  allowedInstalledExtras = [],
  expectedInstalledExtraSha256 = {},
}) {
  const payload = requiredDirectory(payloadRoot, "payloadRoot", { mustExist: true });
  const staged = requiredDirectory(stagedRoot, "stagedRoot", { mustExist: true });
  const installed = requiredDirectory(installedRoot, "installedRoot", { mustExist: true });
  const displaced = requiredDirectory(displacedRoot, "displacedRoot", { mustExist: false });
  assertDistinctPaths([
    ["payloadRoot", payload],
    ["stagedRoot", staged],
    ["installedRoot", installed],
    ["displacedRoot", displaced],
  ]);
  if (path.parse(staged).root.toLocaleLowerCase("en-US") !== path.parse(installed).root.toLocaleLowerCase("en-US")
    || path.parse(displaced).root.toLocaleLowerCase("en-US") !== path.parse(installed).root.toLocaleLowerCase("en-US")) {
    fail("materialization_volume_mismatch", "Stage, installed, and displaced roots must share one volume");
  }
  if (fs.existsSync(displaced)) {
    fail("materialization_displaced_exists", `Refusing to overwrite displaced installer evidence: ${displaced}`);
  }

  const stagedVerification = verifyInstalledPayload({
    payloadRoot: payload,
    installedRoot: staged,
    requiredRelativePaths,
    allowedInstalledExtras,
    expectedInstalledExtraSha256,
  });
  let displacedCurrent = false;
  let activated = false;
  try {
    fs.renameSync(installed, displaced);
    displacedCurrent = true;
    fs.renameSync(staged, installed);
    activated = true;
    const installedVerification = verifyInstalledPayload({
      payloadRoot: payload,
      installedRoot: installed,
      requiredRelativePaths,
      allowedInstalledExtras,
      expectedInstalledExtraSha256,
    });
    return Object.freeze({
      ok: true,
      installedRoot: installed,
      displacedRoot: displaced,
      stagedVerification,
      installedVerification,
    });
  } catch (error) {
    try {
      if (activated && fs.existsSync(installed) && !fs.existsSync(staged)) {
        fs.renameSync(installed, staged);
        activated = false;
      }
      if (displacedCurrent && fs.existsSync(displaced) && !fs.existsSync(installed)) {
        fs.renameSync(displaced, installed);
        displacedCurrent = false;
      }
    } catch (restoreError) {
      fail("materialization_restore_failed", "Failed activation could not restore the installer output", {
        cause: error instanceof Error ? error.message : String(error),
        restoreCause: restoreError instanceof Error ? restoreError.message : String(restoreError),
      });
    }
    fail("materialization_activation_failed", "Staged candidate activation failed closed", {
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

module.exports = {
  WindowsInstallMaterializationError,
  activateStagedPayload,
  materializeStagedPayload,
};
