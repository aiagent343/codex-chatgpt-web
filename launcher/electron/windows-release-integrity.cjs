const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { buildFileIndex } = require("./install-integrity.cjs");

const ARCHIVE_ONLY_MODE = "archive_only";
const ISOLATED_NSIS_MODE = "isolated_nsis";
const FORMAL_CRITICAL_FILES = Object.freeze([
  "resources/runtime/manifest.json",
  "Codex Web GPT.exe",
  "d3dcompiler_47.dll",
  "Uninstall Codex Web GPT.exe",
]);

class WindowsReleaseIntegrityError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = "WindowsReleaseIntegrityError";
    this.code = code;
    this.details = details;
  }
}

function fail(code, message, details = null) {
  throw new WindowsReleaseIntegrityError(code, message, details);
}

function requiredString(value, label) {
  if (typeof value !== "string" || !value.trim()) {
    fail("invalid_release_integrity_contract", `${label} is required`);
  }
  return value.trim();
}

function windowsPathKey(value, label) {
  const pathname = requiredString(value, label);
  if (!path.win32.isAbsolute(pathname)) {
    fail("invalid_release_integrity_contract", `${label} must be an absolute Windows path`);
  }
  return path.win32.normalize(pathname).toLocaleLowerCase("en-US");
}

function identityKey(value, label) {
  return requiredString(value, label).toLocaleLowerCase("en-US");
}

function planWindowsFreshGate(input) {
  if (!input || typeof input !== "object") {
    fail("invalid_release_integrity_contract", "Fresh gate input is required");
  }
  const mode = requiredString(input.mode, "mode");
  if (![ARCHIVE_ONLY_MODE, ISOLATED_NSIS_MODE].includes(mode)) {
    fail("unknown_release_verification_mode", "Unknown Windows release verification mode", { phase: "plan" });
  }
  const formal = input.formal ?? {};
  const candidate = input.candidate ?? {};
  const formalPresent = formal.present === true;
  const installerExecutionRequested = input.installerExecutionRequested === true;

  if (mode === ARCHIVE_ONLY_MODE) {
    if (installerExecutionRequested) {
      fail("archive_only_installer_dispatch_forbidden", "Archive-only verification cannot execute an installer", {
        phase: "plan",
        mode,
        formalPresent,
        installerDispatchCount: 0,
      });
    }
    return Object.freeze({
      mode,
      formalPresent,
      installerDispatchAllowed: false,
      installerDispatchCount: 0,
      requiresFormalInvariantSnapshot: formalPresent,
    });
  }

  if (!installerExecutionRequested) {
    fail("isolated_nsis_dispatch_not_explicit", "Isolated NSIS verification requires an explicit dispatch request", {
      phase: "plan",
      mode,
      formalPresent,
      installerDispatchCount: 0,
    });
  }

  const formalAppId = identityKey(formal.appId, "formal.appId");
  const candidateAppId = identityKey(candidate.appId, "candidate.appId");
  const formalUninstallIdentity = identityKey(formal.uninstallIdentity, "formal.uninstallIdentity");
  const candidateUninstallIdentity = identityKey(candidate.uninstallIdentity, "candidate.uninstallIdentity");
  const formalInstallRoot = windowsPathKey(formal.installRoot, "formal.installRoot");
  const candidateInstallRoot = windowsPathKey(candidate.installRoot, "candidate.installRoot");
  const formalProcessNamespace = identityKey(formal.processNamespace, "formal.processNamespace");
  const candidateProcessNamespace = identityKey(candidate.processNamespace, "candidate.processNamespace");
  const proof = input.isolationProof ?? {};

  // /D only changes $INSTDIR. Electron-builder derives the uninstall identity
  // from appId, so a different destination is not product isolation.
  const conflicts = [];
  if (formalAppId === candidateAppId) conflicts.push("appId");
  if (formalUninstallIdentity === candidateUninstallIdentity) conflicts.push("uninstallIdentity");
  if (formalInstallRoot === candidateInstallRoot) conflicts.push("installRoot");
  if (formalProcessNamespace === candidateProcessNamespace) conflicts.push("processNamespace");
  if (proof.destinationOverrideOnly === true) conflicts.push("destinationOverrideOnly");
  if (proof.independentAppId !== true) conflicts.push("independentAppIdProof");
  if (proof.independentUninstallRoot !== true) conflicts.push("independentUninstallRootProof");
  if (proof.independentInstallRoot !== true) conflicts.push("independentInstallRootProof");
  if (proof.independentProcessNamespace !== true) conflicts.push("independentProcessNamespaceProof");
  if (conflicts.length > 0) {
    fail("nsis_product_isolation_unproved", "NSIS execution is forbidden without independent product identity", {
      phase: "plan",
      mode,
      formalPresent,
      installerDispatchCount: 0,
      conflicts: Object.freeze(conflicts),
    });
  }

  return Object.freeze({
    mode,
    formalPresent,
    installerDispatchAllowed: true,
    installerDispatchCount: 0,
    requiresFormalInvariantSnapshot: formalPresent,
  });
}

function sha256File(filePath, io = fs) {
  return crypto.createHash("sha256").update(io.readFileSync(filePath)).digest("hex").toUpperCase();
}

function criticalFileEvidence(root, relativePath, io = fs) {
  const absolutePath = path.join(root, ...relativePath.split("/"));
  if (!io.existsSync(absolutePath)) return Object.freeze({ exists: false, bytes: null, sha256: null });
  const stat = io.lstatSync(absolutePath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    fail("formal_critical_file_invalid", "Formal critical path is not a regular file", {
      phase: "snapshot",
      field: relativePath,
    });
  }
  return Object.freeze({ exists: true, bytes: stat.size, sha256: sha256File(absolutePath, io) });
}

function directoryEvidence(root, io = fs) {
  if (!io.existsSync(root)) return Object.freeze({ exists: false, files: 0, bytes: 0, sha256: null });
  const digest = crypto.createHash("sha256");
  let files = 0;
  let bytes = 0;
  const walk = (absoluteDirectory, relativeDirectory) => {
    const entries = io.readdirSync(absoluteDirectory, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name, "en-US"));
    for (const entry of entries) {
      const absolutePath = path.join(absoluteDirectory, entry.name);
      const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      const stat = io.lstatSync(absolutePath);
      if (stat.isSymbolicLink()) {
        fail("formal_root_link_forbidden", "Formal install root contains a symbolic link", {
          phase: "snapshot",
          field: relativePath,
        });
      }
      if (stat.isDirectory()) {
        walk(absolutePath, relativePath);
      } else if (stat.isFile()) {
        const fileHash = sha256File(absolutePath, io);
        digest.update(`${relativePath.replace(/\\/g, "/")}\0${stat.size}\0${fileHash}\n`);
        files += 1;
        bytes += stat.size;
      } else {
        fail("formal_root_entry_invalid", "Formal install root contains an unsupported entry", {
          phase: "snapshot",
          field: relativePath,
        });
      }
    }
  };
  walk(root, "");
  return Object.freeze({ exists: true, files, bytes, sha256: digest.digest("hex").toUpperCase() });
}

const ROLLBACK_READY_STATUS = "READY";
const ROLLBACK_TRANSITION_STATUS = "CONSUMING";
const ROLLBACK_CONSUMED_STATUS = "CONSUMED";
const ROLLBACK_INVALID_STATUS = "INVALID";
const ROLLBACK_PROGRAM_DIRECTORY = "codex-web-gpt-launcher";
const ROLLBACK_MANAGED_DIRECTORY = "managed";
const ROLLBACK_MANIFEST_NAME = "rollback-manifest.json";
const ROLLBACK_TRANSITION_CLAIM = "rollback-transition.claim";

function rollbackPath(root, name, io = fs) {
  const resolvedRoot = path.resolve(requiredString(root, "rollbackRoot"));
  const resolved = path.resolve(resolvedRoot, name);
  const relative = path.relative(resolvedRoot, resolved);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    fail("rollback_path_escape", "Rollback payload path escaped its owned root", {
      phase: "rollback-preflight",
      changedFields: Object.freeze([name]),
      installerDispatchCount: 0,
    });
  }
  let rootStat;
  try {
    rootStat = io.lstatSync(resolvedRoot);
  } catch {
    fail("rollback_root_missing", "Rollback root is missing", {
      phase: "rollback-preflight",
      changedFields: Object.freeze(["rollbackRoot"]),
      installerDispatchCount: 0,
    });
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    fail("rollback_root_invalid", "Rollback root is not an owned directory", {
      phase: "rollback-preflight",
      changedFields: Object.freeze(["rollbackRoot"]),
      installerDispatchCount: 0,
    });
  }
  const realRoot = io.realpathSync(resolvedRoot);
  if (io.existsSync(resolved)) {
    const realResolved = io.realpathSync(resolved);
    const realRelative = path.relative(realRoot, realResolved);
    if (!realRelative || realRelative.startsWith("..") || path.isAbsolute(realRelative)) {
      fail("rollback_path_escape", "Rollback payload resolved outside its owned root", {
        phase: "rollback-preflight",
        changedFields: Object.freeze([name]),
        installerDispatchCount: 0,
      });
    }
  }
  return resolved;
}

function readRollbackManifest(rollbackRoot, io = fs) {
  const manifestPath = rollbackPath(rollbackRoot, ROLLBACK_MANIFEST_NAME, io);
  let stat;
  let parsed;
  try {
    stat = io.lstatSync(manifestPath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("not a regular file");
    parsed = JSON.parse(io.readFileSync(manifestPath, "utf8"));
  } catch {
    fail("rollback_manifest_invalid", "Rollback manifest is missing or invalid", {
      phase: "rollback-preflight",
      changedFields: Object.freeze(["rollbackManifest"]),
      installerDispatchCount: 0,
    });
  }
  if (!parsed || parsed.schemaVersion !== 1
    || typeof parsed.rollbackIdentity !== "string" || !parsed.rollbackIdentity.trim()
    || typeof parsed.status !== "string" || typeof parsed.consumed !== "boolean") {
    fail("rollback_manifest_invalid", "Rollback manifest contract is incomplete", {
      phase: "rollback-preflight",
      changedFields: Object.freeze(["rollbackManifest"]),
      installerDispatchCount: 0,
    });
  }
  return Object.freeze({ manifestPath, manifest: parsed });
}

function assertRollbackDirectory(root, label, io = fs) {
  let stat;
  try {
    stat = io.lstatSync(root);
  } catch {
    fail("rollback_payload_missing", `Rollback ${label} payload is missing`, {
      phase: "rollback-preflight",
      changedFields: Object.freeze([label]),
      installerDispatchCount: 0,
    });
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    fail("rollback_payload_invalid", `Rollback ${label} payload is not an owned directory`, {
      phase: "rollback-preflight",
      changedFields: Object.freeze([label]),
      installerDispatchCount: 0,
    });
  }
}

function assertRollbackEvidenceMatches(actual, expected, label) {
  if (!expected || !Number.isInteger(expected.files) || expected.files < 1
    || !Number.isInteger(expected.bytes) || expected.bytes < 1
    || typeof expected.sha256 !== "string" || !/^[A-F0-9]{64}$/i.test(expected.sha256)
    || actual.exists !== true || actual.files !== expected.files || actual.bytes !== expected.bytes
    || actual.sha256 !== expected.sha256.toUpperCase()) {
    fail("rollback_payload_mismatch", `Rollback ${label} payload does not match its manifest`, {
      phase: "rollback-preflight",
      changedFields: Object.freeze([label]),
      installerDispatchCount: 0,
    });
  }
}

function rollbackDirectoryEvidence(root, io = fs) {
  if (io !== fs) {
    // Test doubles still need the exact release-index algorithm, including reads
    // through the supplied IO surface.
    const rows = [];
    const walk = (directory, relativeDirectory) => {
      const entries = io.readdirSync(directory, { withFileTypes: true })
        .sort((left, right) => left.name.localeCompare(right.name, "en-US"));
      for (const entry of entries) {
        const absolutePath = path.join(directory, entry.name);
        const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
        const stat = io.lstatSync(absolutePath);
        if (stat.isSymbolicLink()) {
          fail("rollback_payload_invalid", "Rollback payload contains a symbolic link", {
            phase: "rollback-preflight",
            changedFields: Object.freeze([relativePath]),
            installerDispatchCount: 0,
          });
        }
        if (stat.isDirectory()) walk(absolutePath, relativePath);
        else if (stat.isFile()) rows.push({
          relativePath: relativePath.replace(/\\/g, "/"),
          bytes: stat.size,
          sha256: sha256File(absolutePath, io),
        });
        else {
          fail("rollback_payload_invalid", "Rollback payload contains an unsupported entry", {
            phase: "rollback-preflight",
            changedFields: Object.freeze([relativePath]),
            installerDispatchCount: 0,
          });
        }
      }
    };
    walk(root, "");
    rows.sort((left, right) => left.relativePath.localeCompare(right.relativePath, "en-US"));
    return Object.freeze({
      exists: true,
      files: rows.length,
      bytes: rows.reduce((sum, row) => sum + row.bytes, 0),
      sha256: crypto.createHash("sha256").update(JSON.stringify(rows)).digest("hex").toUpperCase(),
    });
  }
  const rows = buildFileIndex(root).map(({ relativePath, bytes, sha256 }) => ({
    relativePath,
    bytes,
    sha256,
  }));
  return Object.freeze({
    exists: true,
    files: rows.length,
    bytes: rows.reduce((sum, row) => sum + row.bytes, 0),
    sha256: crypto.createHash("sha256").update(JSON.stringify(rows)).digest("hex").toUpperCase(),
  });
}

function readPayloadProvenance(manifestPath, label, io = fs) {
  let stat;
  let parsed;
  try {
    stat = io.lstatSync(manifestPath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("not a regular file");
    parsed = JSON.parse(io.readFileSync(manifestPath, "utf8"));
  } catch {
    fail("rollback_payload_manifest_invalid", `Rollback ${label} manifest is missing or invalid`, {
      phase: "rollback-preflight",
      changedFields: Object.freeze([`${label}Manifest`]),
      installerDispatchCount: 0,
    });
  }
  return Object.freeze({
    sha256: sha256File(manifestPath, io),
    sourceCommit: parsed?.sourceCommit,
    buildId: parsed?.buildId,
    bundleId: parsed?.bundleId,
  });
}

function assertRollbackProvenance(manifest, provenance, label) {
  const mismatch = provenance.sha256 !== String(manifest.manifestSha256 ?? "").toUpperCase()
    || provenance.sourceCommit !== manifest.sourceCommit
    || provenance.buildId !== manifest.buildId
    || provenance.bundleId !== manifest.bundleId;
  if (mismatch) {
    fail("rollback_provenance_mismatch", `Rollback ${label} provenance is not bound to its manifest`, {
      phase: "rollback-preflight",
      changedFields: Object.freeze([`${label}Provenance`]),
      installerDispatchCount: 0,
    });
  }
}

function validateRollbackBundle(options = {}) {
  const io = options.io ?? fs;
  const rollbackRoot = path.resolve(requiredString(options.rollbackRoot, "rollbackRoot"));
  const { manifestPath, manifest } = readRollbackManifest(rollbackRoot, io);
  const claimPath = rollbackPath(rollbackRoot, ROLLBACK_TRANSITION_CLAIM, io);
  if (io.existsSync(claimPath) && options.allowTransitionClaim !== true) {
    fail("rollback_state_not_ready", "Rollback bundle has an unsettled transition claim", {
      phase: "rollback-preflight",
      changedFields: Object.freeze(["rollbackTransitionClaim"]),
      installerDispatchCount: 0,
    });
  }
  const allowedStatuses = Array.isArray(options.allowedStatuses) && options.allowedStatuses.length > 0
    ? options.allowedStatuses : [ROLLBACK_READY_STATUS];
  const supportedStatuses = [ROLLBACK_READY_STATUS, ROLLBACK_TRANSITION_STATUS,
    ROLLBACK_CONSUMED_STATUS, ROLLBACK_INVALID_STATUS];
  const statusValid = supportedStatuses.includes(manifest.status) && allowedStatuses.includes(manifest.status);
  const readyStateValid = [ROLLBACK_READY_STATUS, ROLLBACK_TRANSITION_STATUS].includes(manifest.status)
    ? manifest.consumed === false : manifest.consumed === true;
  if (!statusValid || !readyStateValid) {
    fail("rollback_state_not_ready", "Rollback manifest is not in an allowed usable state", {
      phase: "rollback-preflight",
      changedFields: Object.freeze(["rollbackState"]),
      installerDispatchCount: 0,
    });
  }
  if (options.expectedIdentity && manifest.rollbackIdentity !== options.expectedIdentity) {
    fail("rollback_identity_mismatch", "Rollback identity does not match the selected bundle", {
      phase: "rollback-preflight",
      changedFields: Object.freeze(["rollbackIdentity"]),
      installerDispatchCount: 0,
    });
  }
  if (path.basename(rollbackRoot).toLocaleLowerCase("en-US")
    !== manifest.rollbackIdentity.toLocaleLowerCase("en-US")) {
    fail("rollback_identity_mismatch", "Rollback directory and manifest identities differ", {
      phase: "rollback-preflight",
      changedFields: Object.freeze(["rollbackIdentity"]),
      installerDispatchCount: 0,
    });
  }
  const programRoot = rollbackPath(rollbackRoot, ROLLBACK_PROGRAM_DIRECTORY, io);
  const managedRoot = rollbackPath(rollbackRoot, ROLLBACK_MANAGED_DIRECTORY, io);
  assertRollbackDirectory(programRoot, "program", io);
  assertRollbackDirectory(managedRoot, "managed", io);
  const program = rollbackDirectoryEvidence(programRoot, io);
  const managed = rollbackDirectoryEvidence(managedRoot, io);
  assertRollbackEvidenceMatches(program, manifest.program, "program");
  assertRollbackEvidenceMatches(managed, manifest.managed, "managed");
  const programProvenance = readPayloadProvenance(
    path.join(programRoot, "resources", "runtime", "manifest.json"), "program", io);
  const managedProvenance = readPayloadProvenance(path.join(managedRoot, "manifest.json"), "managed", io);
  assertRollbackProvenance(manifest, programProvenance, "program");
  assertRollbackProvenance(manifest, managedProvenance, "managed");
  const expected = options.expectedProvenance;
  if (expected && ["sourceCommit", "buildId", "bundleId", "manifestSha256"]
    .some(field => expected[field] !== undefined
      && String(expected[field]).toUpperCase() !== String(manifest[field]).toUpperCase())) {
    fail("rollback_provenance_mismatch", "Rollback provenance does not match the required formal release", {
      phase: "rollback-preflight",
      changedFields: Object.freeze(["expectedProvenance"]),
      installerDispatchCount: 0,
    });
  }
  if (manifest.exactCopyValidated !== true || manifest.hiddenLauncherSmokeRequired !== true
    || manifest.hiddenLauncherSmokePassed !== true || manifest.falseSuccess !== 0) {
    fail("rollback_evidence_incomplete", "Rollback release evidence is incomplete", {
      phase: "rollback-preflight",
      changedFields: Object.freeze(["rollbackEvidence"]),
      installerDispatchCount: 0,
    });
  }
  return Object.freeze({
    ready: manifest.status === ROLLBACK_READY_STATUS && manifest.consumed === false,
    manifestReady: true,
    programReady: true,
    managedReady: true,
    payloadShaVerified: true,
    stateReady: manifest.status === ROLLBACK_READY_STATUS && manifest.consumed === false,
    rollbackRoot,
    manifestPath,
    rollbackIdentity: manifest.rollbackIdentity,
    status: manifest.status,
    consumed: manifest.consumed,
    sourceCommit: manifest.sourceCommit,
    buildId: manifest.buildId,
    bundleId: manifest.bundleId,
    manifestSha256: String(manifest.manifestSha256).toUpperCase(),
    program,
    managed,
  });
}

function writeRollbackManifestAtomic(rollbackRoot, manifest, io = fs) {
  const manifestPath = rollbackPath(rollbackRoot, ROLLBACK_MANIFEST_NAME, io);
  const temporaryPath = `${manifestPath}.tmp-${process.pid}-${crypto.randomBytes(8).toString("hex")}`;
  try {
    io.writeFileSync(temporaryPath, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    io.renameSync(temporaryPath, manifestPath);
  } catch {
    try { if (io.existsSync(temporaryPath)) io.rmSync(temporaryPath, { force: true }); } catch { /* best effort */ }
    fail("rollback_manifest_transition_failed", "Rollback manifest transition was not committed atomically", {
      phase: "rollback-transition",
      changedFields: Object.freeze(["rollbackManifest"]),
      installerDispatchCount: 0,
    });
  }
  return manifestPath;
}

function readRollbackTransitionClaim(rollbackRoot, io = fs) {
  const claimPath = rollbackPath(rollbackRoot, ROLLBACK_TRANSITION_CLAIM, io);
  if (!io.existsSync(claimPath)) return Object.freeze({ claimPath, operationIdentity: null });
  let stat;
  let operationIdentity;
  try {
    stat = io.lstatSync(claimPath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("not a regular file");
    operationIdentity = io.readFileSync(claimPath, "utf8").trim();
  } catch {
    fail("rollback_transition_claim_invalid", "Rollback transition claim is invalid", {
      phase: "rollback-transition",
      changedFields: Object.freeze(["rollbackTransitionClaim"]),
      installerDispatchCount: 0,
    });
  }
  if (!operationIdentity) {
    fail("rollback_transition_claim_invalid", "Rollback transition claim has no identity", {
      phase: "rollback-transition",
      changedFields: Object.freeze(["rollbackTransitionClaim"]),
      installerDispatchCount: 0,
    });
  }
  return Object.freeze({ claimPath, operationIdentity });
}

function claimRollbackTransition(rollbackRoot, operationIdentity, io = fs) {
  const claimPath = rollbackPath(rollbackRoot, ROLLBACK_TRANSITION_CLAIM, io);
  let handle;
  try {
    handle = io.openSync(claimPath, "wx");
    io.writeFileSync(handle, `${operationIdentity}\n`, "utf8");
    io.closeSync(handle);
    handle = null;
    return Object.freeze({ claimPath, created: true });
  } catch (error) {
    if (handle !== undefined && handle !== null) {
      try { io.closeSync(handle); } catch { /* best effort */ }
    }
    if (error?.code === "EEXIST") {
      const existing = readRollbackTransitionClaim(rollbackRoot, io);
      if (existing.operationIdentity === operationIdentity) {
        return Object.freeze({ claimPath, created: false });
      }
    }
    fail("rollback_transition_claim_conflict", "Rollback transition is already claimed", {
      phase: "rollback-transition",
      changedFields: Object.freeze(["rollbackTransitionClaim"]),
      installerDispatchCount: 0,
    });
  }
}

function beginRollbackBundleTransition(options = {}) {
  const io = options.io ?? fs;
  const operationIdentity = requiredString(options.operationIdentity, "operationIdentity");
  const rollbackRoot = path.resolve(requiredString(options.rollbackRoot, "rollbackRoot"));
  const claim = claimRollbackTransition(rollbackRoot, operationIdentity, io);
  try {
    const current = readRollbackManifest(rollbackRoot, io).manifest;
    if (current.lastOperationIdentity === operationIdentity
      && [ROLLBACK_READY_STATUS, ROLLBACK_CONSUMED_STATUS].includes(current.status)) {
      fail("rollback_transition_already_completed", "Rollback operation identity was already completed", {
        phase: "rollback-transition",
        changedFields: Object.freeze(["rollbackOperationIdentity"]),
        installerDispatchCount: 0,
      });
    }
    if (!claim.created && current.status === ROLLBACK_TRANSITION_STATUS
      && current.activeOperationIdentity === operationIdentity && current.consumed === false) {
      fail("rollback_transition_in_progress", "Rollback operation is already in progress and cannot be replayed", {
        phase: "rollback-transition",
        changedFields: Object.freeze(["rollbackOperationIdentity"]),
        installerDispatchCount: 0,
      });
    }
    const evidence = validateRollbackBundle({
      ...options,
      allowTransitionClaim: true,
      allowedStatuses: [ROLLBACK_READY_STATUS],
    });
    const { manifest } = readRollbackManifest(evidence.rollbackRoot, io);
    const next = {
      ...manifest,
      status: ROLLBACK_TRANSITION_STATUS,
      consumed: false,
      stateRevision: Number.isInteger(manifest.stateRevision) ? manifest.stateRevision + 1 : 1,
      activeOperationIdentity: operationIdentity,
    };
    writeRollbackManifestAtomic(evidence.rollbackRoot, next, io);
    return Object.freeze({ status: next.status, operationIdentity, stateRevision: next.stateRevision });
  } catch (error) {
    if (claim.created) {
      try { io.rmSync(claim.claimPath, { force: true }); } catch { /* an unsettled claim remains fail closed */ }
    }
    throw error;
  }
}

function completeRollbackBundleTransition(options = {}) {
  const io = options.io ?? fs;
  const rollbackRoot = path.resolve(requiredString(options.rollbackRoot, "rollbackRoot"));
  const operationIdentity = requiredString(options.operationIdentity, "operationIdentity");
  const claim = readRollbackTransitionClaim(rollbackRoot, io);
  const { manifest } = readRollbackManifest(rollbackRoot, io);
  if (claim.operationIdentity !== operationIdentity) {
    fail("rollback_transition_identity_mismatch", "Rollback transition claim does not match the operation", {
      phase: "rollback-transition",
      changedFields: Object.freeze(["rollbackTransitionClaim"]),
      installerDispatchCount: 0,
    });
  }
  const reusable = options.reusable === true;
  if (manifest.status === (reusable ? ROLLBACK_READY_STATUS : ROLLBACK_CONSUMED_STATUS)
    && manifest.lastOperationIdentity === operationIdentity) {
    if (reusable) {
      validateRollbackBundle({ ...options, allowTransitionClaim: true,
        allowedStatuses: [ROLLBACK_READY_STATUS] });
    }
    try { io.rmSync(claim.claimPath); } catch {
      fail("rollback_manifest_transition_failed", "Settled rollback transition claim could not be released", {
        phase: "rollback-transition",
        changedFields: Object.freeze(["rollbackTransitionClaim"]),
        installerDispatchCount: 0,
      });
    }
    if (!reusable) return Object.freeze({ ready: false, status: manifest.status, consumed: true, operationIdentity });
    const recovered = validateRollbackBundle({ ...options, allowedStatuses: [ROLLBACK_READY_STATUS] });
    return Object.freeze({ ...recovered, operationIdentity });
  }
  if (manifest.status !== ROLLBACK_TRANSITION_STATUS
    || manifest.activeOperationIdentity !== operationIdentity || manifest.consumed !== false) {
    fail("rollback_transition_identity_mismatch", "Rollback transition identity is not current", {
      phase: "rollback-transition",
      changedFields: Object.freeze(["rollbackState"]),
      installerDispatchCount: 0,
    });
  }
  if (reusable) {
    validateRollbackBundle({ ...options, allowTransitionClaim: true,
      allowedStatuses: [ROLLBACK_TRANSITION_STATUS] });
  }
  const next = {
    ...manifest,
    status: reusable ? ROLLBACK_READY_STATUS : ROLLBACK_CONSUMED_STATUS,
    consumed: !reusable,
    stateRevision: Number.isInteger(manifest.stateRevision) ? manifest.stateRevision + 1 : 1,
    activeOperationIdentity: null,
    lastOperationIdentity: operationIdentity,
  };
  writeRollbackManifestAtomic(rollbackRoot, next, io);
  try { io.rmSync(claim.claimPath); } catch {
    fail("rollback_manifest_transition_failed", "Rollback transition claim could not be released", {
      phase: "rollback-transition",
      changedFields: Object.freeze(["rollbackTransitionClaim"]),
      installerDispatchCount: 0,
    });
  }
  if (!reusable) return Object.freeze({ ready: false, status: next.status, consumed: true, operationIdentity });
  const completed = validateRollbackBundle({ ...options, allowedStatuses: [ROLLBACK_READY_STATUS] });
  return Object.freeze({ ...completed, operationIdentity });
}

function invalidateRollbackBundle(options = {}) {
  const io = options.io ?? fs;
  const rollbackRoot = path.resolve(requiredString(options.rollbackRoot, "rollbackRoot"));
  const { manifest } = readRollbackManifest(rollbackRoot, io);
  const next = {
    ...manifest,
    status: ROLLBACK_INVALID_STATUS,
    consumed: true,
    stateRevision: Number.isInteger(manifest.stateRevision) ? manifest.stateRevision + 1 : 1,
    activeOperationIdentity: null,
  };
  writeRollbackManifestAtomic(rollbackRoot, next, io);
  return Object.freeze({ ready: false, status: next.status, consumed: true });
}

function normalizeRegistryValue(value) {
  return typeof value === "string" ? value.trim() : null;
}

function parseUninstallRegistry(output, displayName, executableName = "Codex Web GPT.exe") {
  const blocks = [];
  let current = [];
  for (const line of String(output ?? "").split(/\r?\n/)) {
    if (line.startsWith("HKEY_")) {
      if (current.length > 0) blocks.push(current.join("\n"));
      current = [line];
    } else if (current.length > 0) {
      current.push(line);
    }
  }
  if (current.length > 0) blocks.push(current.join("\n"));
  for (const block of blocks) {
    const rows = block.split(/\r?\n/);
    const key = rows.shift()?.trim() ?? "";
    const values = {};
    for (const row of rows) {
      const match = row.match(/^\s{2,}([^\s].*?)\s{2,}REG_[A-Z_]+\s{2,}(.*)$/);
      if (match) values[match[1].trim()] = match[2].trim();
    }
    const asciiIdentityVisible = [values.DisplayIcon, values.UninstallString, values.QuietUninstallString]
      .some(value => typeof value === "string" && value.toLocaleLowerCase("en-US")
        .includes(executableName.toLocaleLowerCase("en-US")));
    if (values.DisplayName === displayName || asciiIdentityVisible) {
      return Object.freeze({
        present: true,
        key: key.toLocaleLowerCase("en-US"),
        displayName,
        displayIcon: normalizeRegistryValue(values.DisplayIcon),
        uninstallString: normalizeRegistryValue(values.UninstallString),
        quietUninstallString: normalizeRegistryValue(values.QuietUninstallString),
      });
    }
  }
  return Object.freeze({
    present: false,
    key: null,
    displayName,
    displayIcon: null,
    uninstallString: null,
    quietUninstallString: null,
  });
}

function queryUninstallRegistry(displayName, runner = spawnSync) {
  const result = runner("reg.exe", [
    "query",
    "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "/s",
  ], { encoding: "utf8", windowsHide: true, timeout: 15_000 });
  if (result.error || ![0, 1].includes(result.status)) {
    fail("formal_registry_snapshot_failed", "Formal uninstall registry snapshot failed", { phase: "snapshot" });
  }
  return parseUninstallRegistry(result.stdout, displayName);
}

function validateFormalRegistryFile(installRoot, relativePath, label, io = fs) {
  const root = path.resolve(installRoot);
  const absolutePath = path.resolve(root, ...requiredString(relativePath, label).split(/[\\/]/));
  const relative = path.relative(root, absolutePath);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    fail("formal_registry_path_escape", `${label} must stay below the formal install root`, {
      phase: "rollback-registry",
    });
  }
  let rootStat;
  let fileStat;
  try {
    rootStat = io.lstatSync(root);
    fileStat = io.lstatSync(absolutePath);
  } catch {
    fail("formal_registry_file_missing", `${label} is missing`, { phase: "rollback-registry" });
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()
    || !fileStat.isFile() || fileStat.isSymbolicLink()) {
    fail("formal_registry_file_invalid", `${label} is not a regular owned file`, {
      phase: "rollback-registry",
    });
  }
  const realRoot = io.realpathSync(root);
  const realFile = io.realpathSync(absolutePath);
  const realRelative = path.relative(realRoot, realFile);
  if (!realRelative || realRelative.startsWith("..") || path.isAbsolute(realRelative)) {
    fail("formal_registry_path_escape", `${label} resolved outside the formal install root`, {
      phase: "rollback-registry",
    });
  }
  return absolutePath;
}

function exactRegistryBinding(value, expected) {
  return value?.present === true
    && value.displayIcon === expected.displayIcon
    && value.uninstallString === expected.uninstallString
    && value.quietUninstallString === expected.quietUninstallString;
}

async function ensureFormalUninstallRegistryBinding(options = {}) {
  if (typeof options.readRegistry !== "function" || typeof options.writeRegistry !== "function") {
    fail("invalid_release_integrity_contract", "Registry read and write callbacks are required", {
      phase: "rollback-registry",
    });
  }
  const installRoot = path.resolve(requiredString(options.installRoot, "installRoot"));
  if (!path.win32.isAbsolute(installRoot)) {
    fail("invalid_release_integrity_contract", "installRoot must be an absolute Windows path", {
      phase: "rollback-registry",
    });
  }
  const displayName = requiredString(options.displayName, "displayName");
  const executablePath = validateFormalRegistryFile(installRoot,
    options.executableRelativePath ?? "Codex Web GPT.exe", "executableRelativePath", options.io);
  const uninstallerPath = validateFormalRegistryFile(installRoot,
    options.uninstallerRelativePath ?? "Uninstall Codex Web GPT.exe", "uninstallerRelativePath", options.io);
  const expectedUninstallerSha256 = requiredString(options.expectedUninstallerSha256,
    "expectedUninstallerSha256").toUpperCase();
  if (!/^[A-F0-9]{64}$/.test(expectedUninstallerSha256)) {
    fail("invalid_release_integrity_contract", "expectedUninstallerSha256 must be SHA-256", {
      phase: "rollback-registry",
    });
  }
  const actualUninstallerSha256 = sha256File(uninstallerPath, options.io);
  if (actualUninstallerSha256 !== expectedUninstallerSha256) {
    fail("formal_uninstaller_hash_mismatch", "Formal uninstaller does not match rollback evidence", {
      phase: "rollback-registry",
    });
  }
  const expected = Object.freeze({
    displayName,
    displayIcon: `${executablePath},0`,
    uninstallString: `"${uninstallerPath}" /currentuser`,
    quietUninstallString: `"${uninstallerPath}" /currentuser /S`,
  });
  let current;
  try {
    current = await options.readRegistry();
  } catch {
    fail("formal_registry_read_failed", "Formal uninstall registry could not be read", {
      phase: "rollback-registry",
      writeCount: 0,
    });
  }
  let writeCount = 0;
  if (!exactRegistryBinding(current, expected)) {
    let written;
    try {
      written = await options.writeRegistry(expected);
      writeCount = 1;
    } catch {
      fail("formal_registry_write_failed", "Formal uninstall registry could not be restored", {
        phase: "rollback-registry",
        writeCount: 1,
      });
    }
    if (!written || written.written !== true) {
      fail("formal_registry_write_failed", "Formal uninstall registry write was not proved", {
        phase: "rollback-registry",
        writeCount: 1,
      });
    }
    try {
      current = await options.readRegistry();
    } catch {
      fail("formal_registry_read_failed", "Restored uninstall registry could not be verified", {
        phase: "rollback-registry",
        writeCount: 1,
      });
    }
  }
  if (!exactRegistryBinding(current, expected)) {
    fail("formal_registry_binding_mismatch", "Formal uninstall registry is not bound to restored bytes", {
      phase: "rollback-registry",
      writeCount,
    });
  }
  return Object.freeze({
    restored: true,
    writeCount,
    uninstallerSha256: actualUninstallerSha256,
  });
}

function queryFormalRootProcesses(installRoot, runner = spawnSync) {
  const env = { ...process.env, ZHILUOPAN_FORMAL_INSTALL_ROOT: installRoot };
  const script = [
    "$root=[Environment]::GetEnvironmentVariable('ZHILUOPAN_FORMAL_INSTALL_ROOT')",
    "$rows=@(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($root,[System.StringComparison]::OrdinalIgnoreCase) -and (-not $_.CommandLine -or $_.CommandLine -notmatch ' --type=') } | ForEach-Object { [pscustomobject]@{ pid=[int]$_.ProcessId; createdAt=$_.CreationDate.ToUniversalTime().ToString('o'); executablePath=$_.ExecutablePath } })",
    "$rows | ConvertTo-Json -Compress",
  ].join("; ");
  const result = runner("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 20_000,
    env,
  });
  if (result.error || result.status !== 0) {
    fail("formal_process_snapshot_failed", "Formal process identity snapshot failed", { phase: "snapshot" });
  }
  const parsed = result.stdout.trim() ? JSON.parse(result.stdout) : [];
  return Object.freeze((Array.isArray(parsed) ? parsed : [parsed]).map(row => Object.freeze({
    pid: row.pid,
    createdAt: row.createdAt,
    executablePath: windowsPathKey(row.executablePath, "formal process executable"),
  })).sort((left, right) => left.pid - right.pid));
}

async function readServiceGeneration(url, fetchImpl = globalThis.fetch) {
  try {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(5_000) });
    const body = response.ok ? await response.json() : null;
    return Object.freeze({
      reachable: response.ok,
      status: typeof body?.status === "string" ? body.status : null,
      pid: Number.isInteger(body?.pid) ? body.pid : null,
      uptime: Number.isFinite(body?.uptime) ? body.uptime : null,
      acceptingTurns: body?.acceptingTurns === true || body?.accepting_turns === true,
      catalogReady: body?.modelCatalog?.ready === true || body?.catalogReady === true
        || body?.catalog_ready === true,
    });
  } catch {
    return Object.freeze({
      reachable: false,
      status: null,
      pid: null,
      uptime: null,
      acceptingTurns: false,
      catalogReady: false,
    });
  }
}

async function captureWindowsFormalInvariantSnapshot(options = {}) {
  const localAppData = requiredString(options.localAppData ?? process.env.LOCALAPPDATA, "localAppData");
  const userProfile = requiredString(options.userProfile ?? process.env.USERPROFILE, "userProfile");
  const version = requiredString(options.version, "version");
  const displayName = requiredString(options.displayName, "displayName");
  const installRoot = path.resolve(options.installRoot
    ?? path.join(localAppData, "Programs", "codex-web-gpt-launcher"));
  const managedRoot = path.resolve(options.managedRoot
    ?? path.join(userProfile, ".codex-chatgpt-web", "versions", `${version}-win32-x64`));
  const io = options.io ?? fs;
  const formalPresent = io.existsSync(installRoot);
  const files = Object.fromEntries(FORMAL_CRITICAL_FILES.map(relativePath => [
    relativePath,
    criticalFileEvidence(installRoot, relativePath, io),
  ]));
  const managedManifest = criticalFileEvidence(managedRoot, "manifest.json", io);
  const [provider, workbench] = await Promise.all([
    readServiceGeneration(options.providerHealthUrl ?? "http://127.0.0.1:17841/healthz", options.fetchImpl),
    readServiceGeneration(options.workbenchHealthUrl ?? "http://127.0.0.1:17842/healthz", options.fetchImpl),
  ]);
  return Object.freeze({
    formalPresent,
    installRoot: windowsPathKey(installRoot, "installRoot"),
    managedRoot: windowsPathKey(managedRoot, "managedRoot"),
    files: Object.freeze(files),
    formalRootEvidence: directoryEvidence(installRoot, io),
    managedManifest,
    uninstall: queryUninstallRegistry(displayName, options.runner),
    processes: formalPresent ? queryFormalRootProcesses(installRoot, options.runner) : Object.freeze([]),
    services: Object.freeze({ provider, workbench }),
  });
}

function collectChangedFields(before, after, prefix = "") {
  if (Object.is(before, after)) return [];
  if (Array.isArray(before) || Array.isArray(after)) {
    return JSON.stringify(before) === JSON.stringify(after) ? [] : [prefix || "snapshot"];
  }
  if (!before || !after || typeof before !== "object" || typeof after !== "object") {
    return [prefix || "snapshot"];
  }
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  return keys.flatMap(key => collectChangedFields(before[key], after[key], prefix ? `${prefix}.${key}` : key));
}

function assertFormalInvariantUnchanged(before, after) {
  const beforeComparable = { ...before, services: undefined };
  const afterComparable = { ...after, services: undefined };
  const changed = collectChangedFields(beforeComparable, afterComparable);
  for (const serviceName of ["provider", "workbench"]) {
    const prior = before?.services?.[serviceName];
    const current = after?.services?.[serviceName];
    if (prior?.reachable !== current?.reachable
      || prior?.status !== current?.status
      || prior?.pid !== current?.pid
      || prior?.acceptingTurns !== current?.acceptingTurns
      || prior?.catalogReady !== current?.catalogReady
      || (Number.isFinite(prior?.uptime) && Number.isFinite(current?.uptime) && current.uptime < prior.uptime)) {
      changed.push(`services.${serviceName}`);
    }
  }
  const uniqueChanged = [...new Set(changed)].sort();
  if (uniqueChanged.length > 0) {
    fail("formal_runtime_invariant_changed", "Formal runtime changed during release verification", {
      phase: "postflight",
      changedFields: Object.freeze(uniqueChanged),
      installerDispatchCount: 0,
    });
  }
  return Object.freeze({ ok: true, changedFields: Object.freeze([]), installerDispatchCount: 0 });
}

function assertFormalSnapshotHealthy(value) {
  if (!value?.formalPresent) {
    if (value?.uninstall?.present === true || value?.formalRootEvidence?.exists === true) {
      fail("formal_snapshot_not_healthy", "Absent formal root has a dangling product identity", {
        phase: "preflight",
        formalPresent: false,
        installerDispatchCount: 0,
        changedFields: Object.freeze(["danglingFormalIdentity"]),
      });
    }
    return Object.freeze({ ok: true, formalPresent: false });
  }
  const missingFiles = Object.entries(value.files ?? {})
    .filter(([, evidence]) => evidence?.exists !== true)
    .map(([relativePath]) => relativePath);
  const installRoot = windowsPathKey(value.installRoot, "snapshot.installRoot");
  const registryValues = [
    value.uninstall?.displayIcon,
    value.uninstall?.uninstallString,
    value.uninstall?.quietUninstallString,
  ];
  const registryBoundToFormalRoot = value.uninstall?.present === true
    && registryValues.every(entry => typeof entry === "string"
      && path.win32.normalize(entry.replace(/^"/, "")).toLocaleLowerCase("en-US").includes(installRoot));
  const provider = value.services?.provider;
  const workbench = value.services?.workbench;
  const serviceGenerationReady = provider?.reachable === true
    && workbench?.reachable === true
    && provider.status === "ok"
    && workbench.status === "ok"
    && Number.isInteger(provider.pid)
    && provider.pid === workbench.pid
    && provider.acceptingTurns === true
    && provider.catalogReady === true;
  const manifestBound = value.managedManifest?.exists === true
    && value.files?.["resources/runtime/manifest.json"]?.sha256 === value.managedManifest.sha256;
  const failed = [];
  if (value.formalRootEvidence?.exists !== true || !value.formalRootEvidence?.sha256) {
    failed.push("formalRootEvidence");
  }
  if (missingFiles.length > 0) failed.push("criticalFiles");
  if (!manifestBound) failed.push("managedManifest");
  if (!registryBoundToFormalRoot) failed.push("uninstallRegistry");
  if (!Array.isArray(value.processes) || value.processes.length < 1) failed.push("formalProcesses");
  if (!serviceGenerationReady) failed.push("serviceGeneration");
  if (failed.length > 0) {
    fail("formal_snapshot_not_healthy", "Formal runtime is not safe for release verification", {
      phase: "preflight",
      formalPresent: true,
      installerDispatchCount: 0,
      changedFields: Object.freeze(failed),
    });
  }
  return Object.freeze({ ok: true, formalPresent: true });
}

function assertArchiveOnlyReleaseEvidence(value) {
  if (!value || value.archiveExtracted !== true || value.packagedLauncherSmoke !== true
    || value.installerDispatchCount !== 0
    || (value.scope === "fresh_release_gate" && value.directPackagedExact !== true)) {
    fail("archive_only_release_evidence_incomplete", "Archive-only release evidence is incomplete", {
      phase: "postflight",
      mode: ARCHIVE_ONLY_MODE,
      installerDispatchCount: Number.isInteger(value?.installerDispatchCount)
        ? value.installerDispatchCount : null,
    });
  }
  return Object.freeze({
    ok: true,
    mode: ARCHIVE_ONLY_MODE,
    scope: value.scope === "fresh_release_gate" ? "fresh_release_gate" : "packaged_smoke",
    installerDispatchCount: 0,
  });
}

function assertVerifiedFormalRecoveryEvidence(value) {
  const zeroDelta = value?.ledgerDelta
    && ["missions", "dispatches", "operations", "artifacts"]
      .every(key => value.ledgerDelta[key] === 0);
  if (!value || value.exactCopyVerified !== true || value.runtimeRestored !== true
    || value.manifestsEqual !== true || value.modelCatalogWarmupRequestCount !== 1
    || value.installerDispatchCount !== 0 || !zeroDelta) {
    fail("formal_recovery_evidence_incomplete", "Formal recovery evidence is incomplete", {
      phase: "recovery",
      installerDispatchCount: Number.isInteger(value?.installerDispatchCount)
        ? value.installerDispatchCount : null,
    });
  }
  return Object.freeze({ ok: true, installerDispatchCount: 0 });
}

function safeWindowsReleaseIntegrityError(error) {
  const details = error?.details ?? {};
  return Object.freeze({
    name: error instanceof WindowsReleaseIntegrityError ? error.name : "Error",
    code: error instanceof WindowsReleaseIntegrityError ? error.code : "release_integrity_failed",
    phase: typeof details.phase === "string" ? details.phase : null,
    mode: [ARCHIVE_ONLY_MODE, ISOLATED_NSIS_MODE].includes(details.mode) ? details.mode : null,
    formalPresent: typeof details.formalPresent === "boolean" ? details.formalPresent : null,
    installerDispatchCount: Number.isInteger(details.installerDispatchCount)
      ? details.installerDispatchCount : null,
    changedFields: Array.isArray(details.changedFields)
      ? Object.freeze(details.changedFields.filter(value => typeof value === "string").slice(0, 32)) : Object.freeze([]),
    conflicts: Array.isArray(details.conflicts)
      ? Object.freeze(details.conflicts.filter(value => typeof value === "string").slice(0, 16)) : Object.freeze([]),
  });
}

module.exports = {
  ARCHIVE_ONLY_MODE,
  ISOLATED_NSIS_MODE,
  WindowsReleaseIntegrityError,
  assertArchiveOnlyReleaseEvidence,
  assertFormalInvariantUnchanged,
  assertFormalSnapshotHealthy,
  assertVerifiedFormalRecoveryEvidence,
  beginRollbackBundleTransition,
  captureWindowsFormalInvariantSnapshot,
  completeRollbackBundleTransition,
  ensureFormalUninstallRegistryBinding,
  invalidateRollbackBundle,
  parseUninstallRegistry,
  planWindowsFreshGate,
  queryUninstallRegistry,
  safeWindowsReleaseIntegrityError,
  validateRollbackBundle,
};
