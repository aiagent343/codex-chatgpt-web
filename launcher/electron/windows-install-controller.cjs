const fs = require("node:fs");
const path = require("node:path");
const { verifyInstalledPayload } = require("./install-integrity.cjs");
const { safeInstallerLifecycleError } = require("./windows-installer-lifecycle.cjs");

const ZERO_GATES = Object.freeze([
  "activeTurns",
  "activeMissions",
  "activeRecoveries",
  "staleLeases",
  "orphanAttempts",
  "activeAttempts",
  "validLeases",
  "outbox",
  "currentUnknown",
  "currentAmbiguous",
  "visibleOwnedWindowCount",
]);

class WindowsInstallControllerError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = "WindowsInstallControllerError";
    this.code = code;
    this.details = details;
  }
}

function fail(code, message, details = null) {
  throw new WindowsInstallControllerError(code, message, details);
}

function requiredString(value, label) {
  if (typeof value !== "string" || !value.trim()) fail("invalid_install_contract", `${label} is required`);
  return value.trim();
}

function windowsPathKey(value, label = "path") {
  const pathname = requiredString(value, label);
  if (!path.win32.isAbsolute(pathname)) fail("invalid_install_contract", `${label} must be an absolute Windows path`);
  return path.win32.normalize(pathname).toLocaleLowerCase("en-US");
}

function normalizeProcessAudit(value) {
  if (!value || value.queryCompleted !== true || value.moduleAuditComplete !== true
    || !Array.isArray(value.processes)) {
    fail("process_audit_incomplete", "Windows process and module audit must complete without omissions");
  }
  const seen = new Set();
  const processes = value.processes.map((record, index) => {
    if (!record || !Number.isInteger(record.pid) || record.pid < 1
      || !Number.isInteger(record.parentPid) || record.parentPid < 0
      || !Number.isFinite(record.createdAtMs) || record.createdAtMs < 0) {
      fail("process_audit_invalid", `Process audit row ${index} has an invalid identity`);
    }
    if (seen.has(record.pid)) fail("process_audit_invalid", `Duplicate process id ${record.pid}`);
    seen.add(record.pid);
    if (!Array.isArray(record.modules) || record.modules.length > 512
      || record.modules.some(modulePath => typeof modulePath !== "string" || !modulePath.trim()
        || modulePath.length > 32_767 || !path.win32.isAbsolute(modulePath))) {
      fail("process_audit_invalid", `Process audit row ${index} has an invalid module collection`);
    }
    return Object.freeze({
      pid: record.pid,
      parentPid: record.parentPid,
      createdAtMs: record.createdAtMs,
      executablePath: typeof record.executablePath === "string" ? record.executablePath : "",
      commandLine: typeof record.commandLine === "string" ? record.commandLine : "",
      modules: Object.freeze([...record.modules]),
    });
  });
  return Object.freeze(processes);
}

function boundedNonNegativeInteger(value, fallback, { minimum = 0, maximum, label }) {
  const resolved = value === undefined ? fallback : value;
  if (!Number.isInteger(resolved) || resolved < minimum || resolved > maximum) {
    fail("invalid_install_contract", `${label} must be an integer from ${minimum} through ${maximum}`);
  }
  return resolved;
}

function safeNativeErrorCode(error) {
  return typeof error?.code === "string" && /^[A-Z0-9_]+$/.test(error.code)
    ? error.code : "UNKNOWN";
}

function createBoundedReadOnlyProcessAudit({
  audit,
  maxAttempts = 2,
  retryDelayMs = 250,
  sleep = delayMs => new Promise(resolve => setTimeout(resolve, delayMs)),
  onEvidence = null,
} = {}) {
  if (typeof audit !== "function" || typeof sleep !== "function"
    || (onEvidence !== null && typeof onEvidence !== "function")) {
    fail("invalid_install_contract", "Read-only process audit callbacks must be functions");
  }
  const attempts = boundedNonNegativeInteger(maxAttempts, 2, {
    minimum: 1, maximum: 2, label: "processAuditMaxAttempts",
  });
  const delayMs = boundedNonNegativeInteger(retryDelayMs, 250, {
    minimum: 0, maximum: 5_000, label: "processAuditRetryDelayMs",
  });

  return async rawInput => {
    const phase = requiredString(rawInput?.phase, "process audit phase");
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        const value = await audit(Object.freeze({
          ...(rawInput ?? {}),
          phase,
          readOnly: true,
          auditAttempt: attempt,
        }));
        normalizeProcessAudit(value);
        onEvidence?.(Object.freeze({
          type: "read-only-process-audit-attempt",
          phase,
          attempt,
          result: "PASS",
          code: null,
        }));
        return value;
      } catch (error) {
        if (error instanceof WindowsInstallControllerError) {
          onEvidence?.(Object.freeze({
            type: "read-only-process-audit-attempt",
            phase,
            attempt,
            result: "FAIL_CLOSED",
            code: error.code,
          }));
          throw error;
        }
        const code = safeNativeErrorCode(error);
        const retrying = code === "ETIMEDOUT" && attempt < attempts;
        onEvidence?.(Object.freeze({
          type: "read-only-process-audit-attempt",
          phase,
          attempt,
          result: retrying ? "RETRYING" : "FAIL_CLOSED",
          code,
        }));
        if (code !== "ETIMEDOUT") {
          fail("read_only_process_audit_failed", `${phase} read-only process audit failed closed`, {
            phase,
            attempts: attempt,
            lastCode: code,
          });
        }
        if (!retrying) {
          fail("read_only_process_audit_timeout", `${phase} read-only process audit exhausted its bounded timeout recovery`, {
            phase,
            attempts: attempt,
            lastCode: code,
          });
        }
        if (delayMs > 0) await sleep(delayMs);
      }
    }
    fail("read_only_process_audit_timeout", `${phase} read-only process audit exhausted its bounded timeout recovery`);
  };
}

function descendantsOf(processes, seedPids) {
  const selected = new Set(seedPids);
  const byPid = new Map(processes.map(process => [process.pid, process]));
  let changed = true;
  while (changed) {
    changed = false;
    for (const process of processes) {
      if (selected.has(process.parentPid) && !selected.has(process.pid)) {
        const parent = byPid.get(process.parentPid);
        if (!parent || process.createdAtMs < parent.createdAtMs) {
          fail("process_audit_invalid", `Process ${process.pid} has a stale or impossible parent identity`);
        }
        selected.add(process.pid);
        changed = true;
      }
    }
  }
  for (const process of processes) {
    if (!selected.has(process.pid) || !selected.has(process.parentPid)) continue;
    const parent = byPid.get(process.parentPid);
    if (!parent || process.createdAtMs < parent.createdAtMs) {
      fail("process_audit_invalid", `Process ${process.pid} has a stale or impossible parent identity`);
    }
  }
  return selected;
}

function planOwnedProcesses({ processes: audit, stoppableExecutablePaths, preservedCommandMarkers }) {
  const processes = normalizeProcessAudit(audit);
  const executableKeys = new Set(stoppableExecutablePaths.map((value, index) =>
    windowsPathKey(value, `stoppableExecutablePaths[${index}]`)));
  const markers = preservedCommandMarkers.map((value, index) =>
    requiredString(value, `preservedCommandMarkers[${index}]`).toLocaleLowerCase("en-US"));
  const stoppableSeeds = processes.filter(record => record.executablePath
    && executableKeys.has(windowsPathKey(record.executablePath, "process executable"))).map(record => record.pid);
  const preservedSeeds = processes.filter(record => markers.some(marker =>
    record.commandLine.toLocaleLowerCase("en-US").includes(marker))).map(record => record.pid);
  const stoppablePids = descendantsOf(processes, stoppableSeeds);
  const preservedPids = descendantsOf(processes, preservedSeeds);
  const overlap = [...stoppablePids].filter(pid => preservedPids.has(pid));
  if (overlap.length > 0) {
    fail("process_ownership_overlap", "Stoppable runtime and preserved browser trees overlap", { pids: overlap });
  }
  const select = pids => Object.freeze(processes.filter(record => pids.has(record.pid))
    .sort((left, right) => left.pid - right.pid));
  return Object.freeze({
    stoppable: select(stoppablePids),
    preserved: select(preservedPids),
  });
}

function mappedModuleOwners(processes, requiredModulePaths) {
  if (!Array.isArray(processes)) {
    fail("process_audit_invalid", "Mapped module audit requires validated process rows");
  }
  const required = new Set(requiredModulePaths.map((value, index) =>
    windowsPathKey(value, `requiredModulePaths[${index}]`)));
  return Object.freeze(processes.flatMap((process, processIndex) => {
    if (!process || !Array.isArray(process.modules)
      || process.modules.some(modulePath => typeof modulePath !== "string")) {
      fail("process_audit_invalid", `Process audit row ${processIndex} has an invalid module collection`);
    }
    return process.modules.flatMap(modulePath => {
    let key;
    try {
      key = windowsPathKey(modulePath, "mapped module path");
    } catch {
      return [];
    }
      return required.has(key) ? [{ pid: process.pid, modulePath }] : [];
    });
  }));
}

function probeRenameRoundTrip(filePaths, io = fs) {
  const records = [];
  for (const [index, filePath] of filePaths.entries()) {
    const source = path.resolve(requiredString(filePath, `filePaths[${index}]`));
    let stat;
    try {
      stat = io.lstatSync(source);
    } catch (error) {
      fail("file_lock_probe_failed", `Required install file is missing: ${source}`, {
        cause: error instanceof Error ? error.message : String(error),
      });
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      fail("file_lock_probe_failed", `Required install path is not a regular file: ${source}`);
    }
    const probe = `${source}.zhiluopan-install-probe-${process.pid}-${index}`;
    if (io.existsSync(probe)) fail("file_lock_probe_failed", `Install probe path already exists: ${probe}`);
    let moved = false;
    try {
      io.renameSync(source, probe);
      moved = true;
      io.renameSync(probe, source);
      moved = false;
      records.push(Object.freeze({ path: source, released: true }));
    } catch (error) {
      if (moved) {
        try {
          io.renameSync(probe, source);
          moved = false;
        } catch (restoreError) {
          fail("file_lock_probe_restore_failed", `Install file probe could not restore ${source}`, {
            probe,
            cause: restoreError instanceof Error ? restoreError.message : String(restoreError),
          });
        }
      }
      fail("file_lock_probe_failed", `Install file is still mapped or locked: ${source}`, {
        cause: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return Object.freeze(records);
}

function assertReadiness(value, label, { lockExpected = false } = {}) {
  if (!value || value.providerReady !== true || value.workbenchReady !== true
    || value.browserReady !== true || value.authReady !== true || value.modelReady !== true
    || value.dedicatedBrowserReady !== true || value.sqliteIntegrity !== "ok"
    || value.sourceProvenanceReady !== true || value.packageProvenanceReady !== true
    || value.rollbackReady !== true || value.rollbackManifestReady !== true
    || value.rollbackProgramReady !== true || value.rollbackManagedReady !== true
    || value.rollbackPayloadShaVerified !== true || value.rollbackStateReady !== true
    || value.schemaReady !== true
    || value.maintenanceLockPresent !== lockExpected
    || (lockExpected && value.maintenanceLockOwned !== true)) {
    fail("install_readiness_failed", `${label} readiness gate failed`, value ?? null);
  }
  const nonZero = ZERO_GATES.filter(key => value[key] !== 0);
  if (nonZero.length > 0) fail("install_readiness_failed", `${label} is not idle`, { nonZero });
  return Object.freeze({ ...value });
}

function safeModelCatalogWarmupDetails(value) {
  return Object.freeze({
    ok: value?.ok === true,
    method: typeof value?.method === "string" ? value.method : null,
    endpoint: typeof value?.endpoint === "string" ? value.endpoint : null,
    httpStatus: Number.isInteger(value?.httpStatus) ? value.httpStatus : null,
    catalogReady: value?.catalogReady === true,
    readOnly: value?.readOnly === true,
    requestCount: Number.isInteger(value?.requestCount) ? value.requestCount : null,
    readinessPolls: Number.isInteger(value?.readinessPolls) ? value.readinessPolls : null,
    stableReadySamples: Number.isInteger(value?.stableReadySamples) ? value.stableReadySamples : null,
    servicePid: Number.isInteger(value?.servicePid) ? value.servicePid : null,
    serviceUptimeStart: Number.isFinite(value?.serviceUptimeStart) ? value.serviceUptimeStart : null,
    serviceUptimeEnd: Number.isFinite(value?.serviceUptimeEnd) ? value.serviceUptimeEnd : null,
  });
}

const SAFE_MODEL_CATALOG_ERROR_CODES = new Set([
  "invalid_model_catalog_warmup_contract",
  "model_catalog_credentials_missing",
  "model_catalog_transport_unavailable",
  "model_catalog_health_invalid",
  "model_catalog_health_failed",
  "model_catalog_http_failed",
  "model_catalog_generation_changed",
  "model_catalog_not_ready",
  "model_catalog_warmup_timeout",
  "model_catalog_transport_failed",
]);

function safeModelCatalogWarmupError(error, phase) {
  const details = error?.details;
  const failureOrigin = ["upstream-response", "upstream-transport", "upstream-invalid-response", "last-known-good-invalid"]
    .includes(details?.failureOrigin) ? details.failureOrigin : null;
  return Object.freeze({
    name: error?.name === "ModelCatalogWarmupError" ? "ModelCatalogWarmupError" : "Error",
    code: SAFE_MODEL_CATALOG_ERROR_CODES.has(error?.code) ? error.code : "model_catalog_adapter_error",
    phase,
    adapterPhase: ["start-readiness", "model-request", "post-model-health"].includes(details?.phase)
      ? details.phase : null,
    httpStatus: Number.isInteger(details?.httpStatus) ? details.httpStatus : null,
    readinessPolls: Number.isInteger(details?.readinessPolls) ? details.readinessPolls : null,
    modelRequestCount: Number.isInteger(details?.modelRequestCount) ? details.modelRequestCount : null,
    lastHealthStatus: Number.isInteger(details?.lastHealthStatus) ? details.lastHealthStatus : null,
    lastServicePid: Number.isInteger(details?.lastServicePid) ? details.lastServicePid : null,
    lastServiceUptime: Number.isFinite(details?.lastServiceUptime) ? details.lastServiceUptime : null,
    stableReadySamples: Number.isInteger(details?.stableReadySamples) ? details.stableReadySamples : null,
    requiredStableReadySamples: Number.isInteger(details?.requiredStableReadySamples)
      ? details.requiredStableReadySamples : null,
    generationValid: typeof details?.generationValid === "boolean" ? details.generationValid : null,
    catalogReady: typeof details?.catalogReady === "boolean" ? details.catalogReady : null,
    readyServicePid: Number.isInteger(details?.readyServicePid) ? details.readyServicePid : null,
    readyServiceUptime: Number.isFinite(details?.readyServiceUptime) ? details.readyServiceUptime : null,
    failureOrigin,
  });
}

function safeStoredModelCatalogWarmupDetails(value) {
  const phase = ["candidate", "rollback", "previous-runtime"].includes(value?.phase) ? value.phase : null;
  const adapter = value?.adapterError;
  return Object.freeze({
    phase,
    adapterThrew: value?.adapterThrew === true,
    adapterError: Object.freeze({
      name: adapter?.name === "ModelCatalogWarmupError" ? "ModelCatalogWarmupError" : "Error",
      code: SAFE_MODEL_CATALOG_ERROR_CODES.has(adapter?.code) ? adapter.code : "model_catalog_adapter_error",
      phase,
      adapterPhase: ["start-readiness", "model-request", "post-model-health"].includes(adapter?.adapterPhase)
        ? adapter.adapterPhase : null,
      httpStatus: Number.isInteger(adapter?.httpStatus) ? adapter.httpStatus : null,
      readinessPolls: Number.isInteger(adapter?.readinessPolls) ? adapter.readinessPolls : null,
      modelRequestCount: Number.isInteger(adapter?.modelRequestCount) ? adapter.modelRequestCount : null,
      lastHealthStatus: Number.isInteger(adapter?.lastHealthStatus) ? adapter.lastHealthStatus : null,
      lastServicePid: Number.isInteger(adapter?.lastServicePid) ? adapter.lastServicePid : null,
      lastServiceUptime: Number.isFinite(adapter?.lastServiceUptime) ? adapter.lastServiceUptime : null,
      stableReadySamples: Number.isInteger(adapter?.stableReadySamples) ? adapter.stableReadySamples : null,
      requiredStableReadySamples: Number.isInteger(adapter?.requiredStableReadySamples)
        ? adapter.requiredStableReadySamples : null,
      generationValid: typeof adapter?.generationValid === "boolean" ? adapter.generationValid : null,
      catalogReady: typeof adapter?.catalogReady === "boolean" ? adapter.catalogReady : null,
      readyServicePid: Number.isInteger(adapter?.readyServicePid) ? adapter.readyServicePid : null,
      readyServiceUptime: Number.isFinite(adapter?.readyServiceUptime) ? adapter.readyServiceUptime : null,
      failureOrigin: ["upstream-response", "upstream-transport", "upstream-invalid-response", "last-known-good-invalid"]
        .includes(adapter?.failureOrigin) ? adapter.failureOrigin : null,
    }),
  });
}

function safeControllerErrorEvidence(error) {
  const installerLifecycle = safeInstallerLifecycleError(error);
  if (installerLifecycle.code !== "installer_adapter_error") return installerLifecycle;
  if (error instanceof WindowsInstallControllerError) {
    const processAuditDetails = error?.details;
    const boundedProcessAuditDetails = ["read_only_process_audit_failed", "read_only_process_audit_timeout"]
      .includes(error.code) ? Object.freeze({
        phase: typeof processAuditDetails?.phase === "string"
          && /^[a-z0-9][a-z0-9-]{0,63}$/.test(processAuditDetails.phase)
          ? processAuditDetails.phase : null,
        attempts: Number.isInteger(processAuditDetails?.attempts)
          && processAuditDetails.attempts >= 1 && processAuditDetails.attempts <= 2
          ? processAuditDetails.attempts : null,
        lastCode: typeof processAuditDetails?.lastCode === "string"
          && /^[A-Z0-9_]+$/.test(processAuditDetails.lastCode)
          ? processAuditDetails.lastCode : null,
      }) : null;
    const rollbackDetails = error.code === "rollback_registry_restore_failed"
      || error.code === "rollback_runtime_start_failed" ? Object.freeze({
        phase: error.code === "rollback_registry_restore_failed"
          ? "rollback-registry" : "rollback-runtime-start",
        adapterCode: typeof processAuditDetails?.adapterCode === "string"
          && /^[a-z0-9_]+$/.test(processAuditDetails.adapterCode)
          ? processAuditDetails.adapterCode : null,
        restored: typeof processAuditDetails?.restored === "boolean"
          ? processAuditDetails.restored : null,
        writeCount: Number.isInteger(processAuditDetails?.writeCount)
          && processAuditDetails.writeCount >= 0 && processAuditDetails.writeCount <= 1
          ? processAuditDetails.writeCount : null,
      }) : null;
    const activationAdapterDetails = error.code === "candidate_activation_adapter_error"
      ? Object.freeze({ phase: "candidate-activation", adapterCode: "UNKNOWN" }) : null;
    return Object.freeze({
      name: "WindowsInstallControllerError",
      code: typeof error.code === "string" && /^[a-z0-9_]+$/.test(error.code)
        ? error.code : "install_controller_error",
      details: error.code === "model_catalog_warmup_failed"
        ? safeStoredModelCatalogWarmupDetails(error.details)
        : (rollbackDetails ?? activationAdapterDetails ?? boundedProcessAuditDetails),
    });
  }
  return Object.freeze({ name: "Error", code: "adapter_error", details: null });
}

function assertModelCatalogWarmup(value, label) {
  const safe = safeModelCatalogWarmupDetails(value);
  if (!safe.ok || safe.method !== "GET"
    || safe.endpoint !== "/v1/models?client_version=0.146.1"
    || safe.httpStatus !== 200 || !safe.catalogReady || !safe.readOnly || safe.requestCount !== 1
    || !Number.isInteger(safe.readinessPolls) || safe.readinessPolls < 2
    || !Number.isInteger(safe.stableReadySamples) || safe.stableReadySamples < 2
    || !Number.isInteger(safe.servicePid) || safe.servicePid < 1
    || !Number.isFinite(safe.serviceUptimeStart) || safe.serviceUptimeStart < 0
    || !Number.isFinite(safe.serviceUptimeEnd) || safe.serviceUptimeEnd < safe.serviceUptimeStart) {
    fail("model_catalog_warmup_failed", `${label} model catalog warm-up failed closed`, safe);
  }
  return safe;
}

function assertPostflight(value, expectedIdentity) {
  assertReadiness(value, "post-install", { lockExpected: true });
  const installed = value.installedManifest;
  const managed = value.managedManifest;
  if (!installed || !managed || value.manifestsMatch !== true) {
    fail("post_install_provenance_failed", "Installed and managed manifests are not identical");
  }
  for (const [key, expected] of Object.entries(expectedIdentity)) {
    if (installed[key] !== expected || managed[key] !== expected) {
      fail("post_install_provenance_failed", `Installed ${key} does not match the authorized candidate`);
    }
  }
  return Object.freeze({ ...value });
}

function transition(history, state, details, onStateChange) {
  const record = Object.freeze({ ordinal: history.length + 1, state, ...(details ? { details } : {}) });
  history.push(record);
  if (onStateChange) onStateChange(record);
}

function validateContract(input) {
  if (!input || (input.mode !== "DRY_RUN" && input.mode !== "INSTALL")) {
    fail("invalid_install_contract", "mode must be DRY_RUN or INSTALL");
  }
  requiredString(input.operationIdentity, "operationIdentity");
  const expectedIdentity = input.expectedIdentity;
  for (const key of ["sourceCommit", "buildId", "bundleId"]) requiredString(expectedIdentity?.[key], `expectedIdentity.${key}`);
  if (!Number.isInteger(input.expectedPayloadFiles) || input.expectedPayloadFiles < 1) {
    fail("invalid_install_contract", "expectedPayloadFiles must be a positive integer");
  }
  if (!Array.isArray(input.stoppableExecutablePaths) || input.stoppableExecutablePaths.length === 0
    || !Array.isArray(input.preservedCommandMarkers) || input.preservedCommandMarkers.length === 0
    || !Array.isArray(input.requiredModulePaths) || input.requiredModulePaths.length === 0
    || !Array.isArray(input.requiredRelativePaths) || input.requiredRelativePaths.length === 0
    || !Array.isArray(input.allowedInstalledExtras)) {
    fail("invalid_install_contract", "Process ownership and required module paths must be explicit");
  }
  if (input.mode === "INSTALL") {
    requiredString(input.stagedRoot, "stagedRoot");
    if (!input.expectedInstalledExtraSha256 || typeof input.expectedInstalledExtraSha256 !== "object"
      || Array.isArray(input.expectedInstalledExtraSha256)) {
      fail("invalid_install_contract", "expectedInstalledExtraSha256 must bind every allowed installer extra");
    }
    const expectedExtraKeys = new Set(Object.keys(input.expectedInstalledExtraSha256)
      .map(value => value.split("\\").join("/").toLocaleLowerCase("en-US")));
    const allowedExtraKeys = new Set(input.allowedInstalledExtras
      .map(value => value.split("\\").join("/").toLocaleLowerCase("en-US")));
    if (expectedExtraKeys.size !== allowedExtraKeys.size
      || [...allowedExtraKeys].some(key => !expectedExtraKeys.has(key))
      || Object.values(input.expectedInstalledExtraSha256).some(value => !/^[A-Fa-f0-9]{64}$/.test(String(value)))) {
      fail("invalid_install_contract", "Every allowed installer extra must have one exact SHA-256 binding");
    }
  }
  boundedNonNegativeInteger(input.processAuditMaxAttempts, 2, {
    minimum: 1, maximum: 2, label: "processAuditMaxAttempts",
  });
  boundedNonNegativeInteger(input.processAuditRetryDelayMs, 250, {
    minimum: 0, maximum: 5_000, label: "processAuditRetryDelayMs",
  });
  if (input.onReadOnlyProcessAuditEvidence !== undefined
    && typeof input.onReadOnlyProcessAuditEvidence !== "function") {
    fail("invalid_install_contract", "onReadOnlyProcessAuditEvidence must be a function");
  }
  const rollbackRegistryPair = [
    input.adapters?.restoreRollbackRegistry,
    input.adapters?.startRollbackRuntime,
  ];
  if (rollbackRegistryPair.filter(value => typeof value === "function").length === 1) {
    fail("invalid_install_contract",
      "adapters.restoreRollbackRegistry and adapters.startRollbackRuntime must be supplied together");
  }
  return Object.freeze({ ...input, expectedIdentity: Object.freeze({ ...expectedIdentity }) });
}

async function runWindowsInstallTransaction(rawInput) {
  const input = validateContract(rawInput);
  const adapters = input.adapters ?? {};
  const requiredAdapters = ["preflight", "listProcesses"];
  if (input.mode === "INSTALL") requiredAdapters.push("acquireMaintenanceLock", "releaseMaintenanceLock",
    "stopProcesses", "waitForProcessExit", "claimOperationIdentity", "runInstaller", "materializeCandidate",
    "activateCandidate", "startRuntime", "warmModelCatalog",
    "postflight", "restorePreviousRuntime", "verifyPreviousRuntime", "stopNewRuntime", "rollback",
    "verifyRollback", "verifyPreparedActivation", "beginRollbackTransition", "completeRollbackTransition");
  for (const name of requiredAdapters) {
    if (typeof adapters[name] !== "function") fail("invalid_install_contract", `adapters.${name} is required`);
  }
  const listProcesses = createBoundedReadOnlyProcessAudit({
    audit: adapters.listProcesses,
    maxAttempts: input.processAuditMaxAttempts,
    retryDelayMs: input.processAuditRetryDelayMs,
    sleep: input.processAuditSleep,
    onEvidence: input.onReadOnlyProcessAuditEvidence,
  });

  const history = [];
  const notify = input.onStateChange;
  let lockAcquired = false;
  let runtimeDrainStarted = false;
  let installerStarted = false;
  let installerSettled = false;
  let installerDispatchCount = 0;
  let failure = null;
  let rollbackFailure = null;
  let previousRuntimeRestoreFailure = null;
  let lockReleaseFailure = null;
  let unsafeInstallerSettlement = null;
  let lockRetainedForSafety = false;
  let result = null;
  const catalogWarmupPhases = new Set();
  const warmModelCatalog = async phase => {
    if (catalogWarmupPhases.has(phase)) {
      fail("duplicate_model_catalog_warmup", `${phase} model catalog warm-up was already dispatched`);
    }
    catalogWarmupPhases.add(phase);
    let value;
    try {
      value = await adapters.warmModelCatalog(Object.freeze({
        phase,
        operationIdentity: input.operationIdentity,
      }));
    } catch (error) {
      fail("model_catalog_warmup_failed", `${phase} model catalog warm-up adapter failed closed`, {
        phase,
        adapterThrew: true,
        adapterError: safeModelCatalogWarmupError(error, phase),
      });
    }
    return assertModelCatalogWarmup(value, phase);
  };
  transition(history, "CREATED", { mode: input.mode, operationIdentity: input.operationIdentity }, notify);

  try {
    assertReadiness(await adapters.preflight({ mode: input.mode, locked: false }), "pre-install");
    transition(history, "PREFLIGHT_VERIFIED", null, notify);

    if (input.mode === "DRY_RUN") {
      const audit = await listProcesses({ phase: "dry-run" });
      const plan = planOwnedProcesses({
        processes: audit,
        stoppableExecutablePaths: input.stoppableExecutablePaths,
        preservedCommandMarkers: input.preservedCommandMarkers,
      });
      if (plan.stoppable.length === 0 || plan.preserved.length === 0) {
        fail("process_ownership_incomplete", "Dry-run must observe both stoppable runtime and preserved browser trees");
      }
      transition(history, "PROCESS_SNAPSHOT_CAPTURED", {
        stoppablePids: plan.stoppable.map(record => record.pid),
        preservedPids: plan.preserved.map(record => record.pid),
      }, notify);
      transition(history, "DRY_RUN_READY", null, notify);
      return Object.freeze({
        ok: true,
        mode: input.mode,
        operationIdentity: input.operationIdentity,
        stoppablePids: Object.freeze(plan.stoppable.map(record => record.pid)),
        preservedPids: Object.freeze(plan.preserved.map(record => record.pid)),
        history: Object.freeze(history),
      });
    }

    const preparedActivation = await adapters.verifyPreparedActivation(Object.freeze({
      operationIdentity: input.operationIdentity,
      stagedRoot: input.stagedRoot,
    }));
    if (!preparedActivation || preparedActivation.prepared !== true
      || preparedActivation.operationIdentity !== input.operationIdentity
      || windowsPathKey(preparedActivation.stagedRoot, "preparedActivation.stagedRoot")
        !== windowsPathKey(input.stagedRoot, "stagedRoot")) {
      fail("prepared_activation_not_verified",
        "Activation reservation must be prepared and bound before maintenance or installer work");
    }
    transition(history, "ACTIVATION_RESERVATION_VERIFIED", null, notify);

    await adapters.acquireMaintenanceLock(input.operationIdentity);
    lockAcquired = true;
    transition(history, "LOCK_ACQUIRED", null, notify);
    assertReadiness(await adapters.preflight({ mode: input.mode, locked: true }), "locked pre-install",
      { lockExpected: true });
    transition(history, "LOCKED_PREFLIGHT_VERIFIED", null, notify);

    const audit = await listProcesses({ phase: "before-stop" });
    const plan = planOwnedProcesses({
      processes: audit,
      stoppableExecutablePaths: input.stoppableExecutablePaths,
      preservedCommandMarkers: input.preservedCommandMarkers,
    });
    if (plan.stoppable.length === 0 || plan.preserved.length === 0) {
      fail("process_ownership_incomplete", "Install must observe both stoppable runtime and preserved browser trees");
    }
    const stoppablePids = plan.stoppable.map(record => record.pid);
    transition(history, "PROCESS_SNAPSHOT_CAPTURED", {
      stoppablePids,
      preservedPids: plan.preserved.map(record => record.pid),
    }, notify);

    runtimeDrainStarted = true;
    await adapters.stopProcesses(Object.freeze([...stoppablePids]));
    transition(history, "DRAIN_REQUESTED", { pids: stoppablePids }, notify);
    const remaining = await adapters.waitForProcessExit(Object.freeze([...stoppablePids]), input.processExitTimeoutMs ?? 20_000);
    if (!Array.isArray(remaining) || remaining.length > 0) {
      fail("process_quiescence_failed", "Owned runtime processes did not stop within the bound", { remaining });
    }
    transition(history, "OWNED_PROCESSES_STOPPED", null, notify);

    const afterStopAudit = await listProcesses({ phase: "after-stop" });
    const afterStopProcesses = normalizeProcessAudit(afterStopAudit);
    const afterStopPlan = planOwnedProcesses({
      processes: afterStopAudit,
      stoppableExecutablePaths: input.stoppableExecutablePaths,
      preservedCommandMarkers: input.preservedCommandMarkers,
    });
    if (afterStopPlan.stoppable.length > 0) {
      fail("process_quiescence_failed", "Owned runtime processes reappeared after the stop barrier", {
        pids: afterStopPlan.stoppable.map(record => record.pid),
      });
    }
    if (afterStopPlan.preserved.length === 0) {
      fail("preserved_browser_lost", "Dedicated browser tree disappeared during launcher quiescence");
    }
    const moduleOwners = mappedModuleOwners(afterStopProcesses, input.requiredModulePaths);
    if (moduleOwners.length > 0) {
      fail("module_quiescence_failed", "Required installer files are still mapped", { owners: moduleOwners });
    }
    transition(history, "MODULES_RELEASED", null, notify);

    const renameProbe = input.probeRenameRoundTrip ?? probeRenameRoundTrip;
    const probeResult = await renameProbe(input.requiredModulePaths);
    if (!Array.isArray(probeResult) || probeResult.length !== input.requiredModulePaths.length
      || probeResult.some(record => record?.released !== true)) {
      fail("file_lock_probe_failed", "Required installer files did not pass the rename round-trip");
    }
    transition(history, "FILE_LOCKS_PROVED", null, notify);

    const claimed = await adapters.claimOperationIdentity(input.operationIdentity);
    if (claimed !== true) fail("duplicate_installer_operation", "Installer operation identity was already claimed");
    transition(history, "OPERATION_CLAIMED", { operationIdentity: input.operationIdentity }, notify);
    if (installerDispatchCount !== 0) fail("duplicate_installer_dispatch", "Installer dispatch count is not zero");
    installerDispatchCount += 1;
    installerStarted = true;
    transition(history, "INSTALLER_DISPATCHING", { dispatchCount: installerDispatchCount }, notify);
    const installer = await adapters.runInstaller({ operationIdentity: input.operationIdentity });
    if (!installer || installer.exitCode !== 0) {
      fail("installer_failed", `Silent installer exited with ${installer?.exitCode ?? "unknown"}`);
    }
    if (installer.lifecycleTracked !== true || installer.exactIdentityProved !== true
      || installer.treeSettled !== true || installer.dispatchCount !== 1
      || !Number.isInteger(installer.auditSamples) || installer.auditSamples < 2
      || !Number.isInteger(installer.installerIdentity?.pid) || installer.installerIdentity.pid < 1
      || !Number.isFinite(installer.installerIdentity?.createdAtMs)
      || installer.installerIdentity.createdAtMs < 0) {
      fail("installer_lifecycle_unproved",
        "Silent installer exit was not bound to an exact, settled process tree");
    }
    installerSettled = true;
    transition(history, "INSTALLER_SETTLED", {
      exitCode: installer.exitCode,
      exactIdentityProved: true,
      treeSettled: true,
      auditSamples: installer.auditSamples,
    }, notify);

    transition(history, "STAGING_MATERIALIZING", null, notify);
    const materialized = await adapters.materializeCandidate({
      operationIdentity: input.operationIdentity,
      payloadRoot: input.payloadRoot,
      installerOutputRoot: input.installedRoot,
      stagedRoot: input.stagedRoot,
      expectedInstalledExtraSha256: input.expectedInstalledExtraSha256,
    });
    if (!materialized || materialized.ok !== true) {
      fail("candidate_materialization_failed", "Candidate staging did not return a proved result");
    }
    transition(history, "STAGING_MATERIALIZED", null, notify);
    const stagedPayload = verifyInstalledPayload({
      payloadRoot: input.payloadRoot,
      installedRoot: input.stagedRoot,
      requiredRelativePaths: input.requiredRelativePaths,
      allowedInstalledExtras: input.allowedInstalledExtras,
      expectedInstalledExtraSha256: input.expectedInstalledExtraSha256,
    });
    if (stagedPayload.payloadFiles !== input.expectedPayloadFiles) {
      fail("staged_payload_count_mismatch", "Staged payload file count differs from the authorized package", stagedPayload);
    }
    transition(history, "STAGING_PAYLOAD_VERIFIED", stagedPayload, notify);

    transition(history, "STAGED_CANDIDATE_ACTIVATING", null, notify);
    let activated;
    try {
      activated = await adapters.activateCandidate({
        operationIdentity: input.operationIdentity,
        payloadRoot: input.payloadRoot,
        installedRoot: input.installedRoot,
        stagedRoot: input.stagedRoot,
        expectedInstalledExtraSha256: input.expectedInstalledExtraSha256,
      });
    } catch (error) {
      if (typeof error?.code !== "string" || !/^[a-z0-9_]+$/.test(error.code)) {
        fail("candidate_activation_adapter_error", "Candidate activation adapter failed closed", {
          phase: "candidate-activation",
          adapterCode: "UNKNOWN",
        });
      }
      throw error;
    }
    if (!activated || activated.ok !== true) {
      fail("candidate_activation_failed", "Staged candidate activation did not return a proved result");
    }
    transition(history, "STAGED_CANDIDATE_ACTIVATED", null, notify);

    const payload = verifyInstalledPayload({
      payloadRoot: input.payloadRoot,
      installedRoot: input.installedRoot,
      requiredRelativePaths: input.requiredRelativePaths,
      allowedInstalledExtras: input.allowedInstalledExtras,
      expectedInstalledExtraSha256: input.expectedInstalledExtraSha256,
    });
    if (payload.payloadFiles !== input.expectedPayloadFiles) {
      fail("installed_payload_count_mismatch", "Installed payload file count differs from the authorized package", payload);
    }
    transition(history, "PAYLOAD_VERIFIED", payload, notify);

    await adapters.startRuntime({ hidden: true });
    transition(history, "NEW_RUNTIME_STARTED", null, notify);
    transition(history, "MODEL_CATALOG_WARMUP_REQUESTING", null, notify);
    const catalogWarmup = await warmModelCatalog("candidate");
    transition(history, "MODEL_CATALOG_WARMUP_VERIFIED", catalogWarmup, notify);
    const postflight = assertPostflight(await adapters.postflight(), input.expectedIdentity);
    transition(history, "POST_INSTALL_VERIFIED", null, notify);
    result = { payload, stagedPayload, materialized, activated, catalogWarmup, postflight, installerDispatchCount };
  } catch (error) {
    failure = error;
    if (installerStarted) {
      const safeFailure = safeControllerErrorEvidence(error);
      const rollbackSafe = installerSettled || error?.details?.terminationCompleted === true;
      if (!rollbackSafe) {
        lockRetainedForSafety = true;
        unsafeInstallerSettlement = new WindowsInstallControllerError(
          "installer_tree_settlement_unproved",
          "Rollback was blocked because the dispatched installer tree was not proved stopped",
          Object.freeze({ installerDispatchCount, originalCode: safeFailure.code }),
        );
        transition(history, "ROLLBACK_BLOCKED_INSTALLER_TREE_UNSETTLED", {
          code: safeFailure.code,
          installerDispatchCount,
          lockRetainedForSafety: true,
        }, notify);
      } else {
        transition(history, "ROLLBACK_REQUIRED", {
          code: safeFailure.code,
          details: safeFailure.details,
        }, notify);
        try {
          await adapters.stopNewRuntime();
          transition(history, "NEW_RUNTIME_STOPPED", null, notify);
        } catch (stopError) {
          rollbackFailure = stopError;
          transition(history, "NEW_RUNTIME_STOP_FAILED", null, notify);
        }
        try {
        const rollbackTransition = await adapters.beginRollbackTransition({
          operationIdentity: input.operationIdentity,
        });
        if (!rollbackTransition || rollbackTransition.status !== "CONSUMING"
          || rollbackTransition.operationIdentity !== input.operationIdentity) {
          fail("rollback_transition_not_started", "Rollback payload was not made non-ready before use");
        }
        transition(history, "ROLLBACK_TRANSITION_STARTED", {
          operationIdentity: input.operationIdentity,
        }, notify);
        await adapters.rollback({ operationIdentity: input.operationIdentity });
        transition(history, "ROLLBACK_APPLIED", null, notify);
        if (typeof adapters.restoreRollbackRegistry === "function") {
          transition(history, "ROLLBACK_REGISTRY_RESTORING", null, notify);
          let registry;
          try {
            registry = await adapters.restoreRollbackRegistry({
              operationIdentity: input.operationIdentity,
            });
          } catch (registryError) {
            fail("rollback_registry_restore_failed", "Rollback uninstall registry restoration failed closed", {
              adapterCode: typeof registryError?.code === "string"
                && /^[a-z0-9_]+$/.test(registryError.code) ? registryError.code : "registry_adapter_error",
              restored: false,
              writeCount: Number.isInteger(registryError?.details?.writeCount)
                ? registryError.details.writeCount : null,
            });
          }
          if (!registry || registry.restored !== true
            || !Number.isInteger(registry.writeCount) || ![0, 1].includes(registry.writeCount)) {
            fail("rollback_registry_restore_failed", "Rollback uninstall registry restoration was not proved", {
              adapterCode: "registry_restore_unproved",
              restored: registry?.restored === true,
              writeCount: Number.isInteger(registry?.writeCount) ? registry.writeCount : null,
            });
          }
          transition(history, "ROLLBACK_REGISTRY_RESTORED", {
            restored: true,
            writeCount: registry.writeCount,
          }, notify);
          transition(history, "ROLLBACK_RUNTIME_STARTING", null, notify);
          try {
            await adapters.startRollbackRuntime({
              hidden: true,
              operationIdentity: input.operationIdentity,
            });
          } catch (startError) {
            fail("rollback_runtime_start_failed", "Rollback runtime could not be started", {
              adapterCode: typeof startError?.code === "string"
                && /^[a-z0-9_]+$/.test(startError.code) ? startError.code : "runtime_start_adapter_error",
            });
          }
          transition(history, "ROLLBACK_RUNTIME_STARTED", null, notify);
        }
        transition(history, "ROLLBACK_MODEL_CATALOG_WARMUP_REQUESTING", null, notify);
        const rollbackCatalogWarmup = await warmModelCatalog("rollback");
        transition(history, "ROLLBACK_MODEL_CATALOG_WARMUP_VERIFIED", rollbackCatalogWarmup, notify);
        const verified = await adapters.verifyRollback();
        if (!verified || verified.restored !== true) fail("rollback_verification_failed", "Rollback was not verified");
        transition(history, "ROLLBACK_VERIFIED", null, notify);
        const completedTransition = await adapters.completeRollbackTransition({
          operationIdentity: input.operationIdentity,
          reusable: true,
        });
        if (!completedTransition || completedTransition.ready !== true
          || completedTransition.status !== "READY"
          || completedTransition.operationIdentity !== input.operationIdentity) {
          fail("rollback_transition_not_completed", "Rollback payload was not revalidated before reuse");
        }
        transition(history, "ROLLBACK_TRANSITION_COMPLETED", {
          operationIdentity: input.operationIdentity,
        }, notify);
        } catch (rollbackError) {
          rollbackFailure ??= rollbackError;
          transition(history, "ROLLBACK_FAILED", safeControllerErrorEvidence(rollbackError), notify);
        }
      }
    } else if (runtimeDrainStarted) {
      const safeFailure = safeControllerErrorEvidence(error);
      transition(history, "PREVIOUS_RUNTIME_RESTORE_REQUIRED", {
        code: safeFailure.code,
        details: safeFailure.details,
      }, notify);
      try {
        await adapters.restorePreviousRuntime({ hidden: true });
        transition(history, "PREVIOUS_RUNTIME_STARTED", null, notify);
        transition(history, "PREVIOUS_RUNTIME_MODEL_CATALOG_WARMUP_REQUESTING", null, notify);
        const previousCatalogWarmup = await warmModelCatalog("previous-runtime");
        transition(history, "PREVIOUS_RUNTIME_MODEL_CATALOG_WARMUP_VERIFIED", previousCatalogWarmup, notify);
        const restored = await adapters.verifyPreviousRuntime();
        if (!restored || restored.restored !== true) {
          fail("previous_runtime_verification_failed", "Previous formal runtime was not restored");
        }
        assertReadiness(restored.readiness, "restored previous runtime", { lockExpected: true });
        transition(history, "PREVIOUS_RUNTIME_VERIFIED", null, notify);
      } catch (restoreError) {
        previousRuntimeRestoreFailure = restoreError;
        transition(history, "PREVIOUS_RUNTIME_RESTORE_FAILED", safeControllerErrorEvidence(restoreError), notify);
      }
    }
  } finally {
    if (lockAcquired && !lockRetainedForSafety) {
      try {
        await adapters.releaseMaintenanceLock(input.operationIdentity);
        transition(history, "LOCK_RELEASED", null, notify);
      } catch (releaseError) {
        lockReleaseFailure = releaseError;
        transition(history, "LOCK_RELEASE_FAILED", null, notify);
      }
    } else if (lockAcquired) {
      transition(history, "LOCK_RETAINED_INSTALLER_TREE_UNSETTLED", {
        installerDispatchCount,
      }, notify);
    }
  }

  if (failure || rollbackFailure || previousRuntimeRestoreFailure || lockReleaseFailure
    || unsafeInstallerSettlement) {
    transition(history, "FAILED_CLOSED", null, notify);
    const code = unsafeInstallerSettlement
      ? "installer_tree_settlement_unproved"
      : rollbackFailure
      ? "rollback_failed"
      : previousRuntimeRestoreFailure
        ? "previous_runtime_restore_failed"
        : lockReleaseFailure
          ? "maintenance_lock_release_failed"
          : (failure?.code ?? "install_failed");
    const settlementFailure = unsafeInstallerSettlement ?? rollbackFailure
      ?? previousRuntimeRestoreFailure ?? lockReleaseFailure;
    const originalError = safeControllerErrorEvidence(failure);
    const settlementError = settlementFailure ? safeControllerErrorEvidence(settlementFailure) : null;
    const message = settlementFailure
      ? `Install settlement could not be proved: ${settlementError.code}`
      : (failure instanceof WindowsInstallControllerError ? failure.message : "Install failed closed");
    throw new WindowsInstallControllerError(code, message, Object.freeze({
      installerDispatchCount,
      history: Object.freeze(history),
      originalCode: failure?.code ?? null,
      originalDetails: originalError.details,
      originalFailure: originalError.code,
      settlementFailure: settlementError?.code ?? null,
      settlementDetails: settlementError?.details ?? null,
      lockRetainedForSafety,
    }));
  }

  transition(history, "COMPLETED", null, notify);
  return Object.freeze({
    ok: true,
    mode: input.mode,
    operationIdentity: input.operationIdentity,
    installerDispatchCount: result.installerDispatchCount,
    payload: result.payload,
    stagedPayload: result.stagedPayload,
    materialized: result.materialized,
    activated: result.activated,
    catalogWarmup: result.catalogWarmup,
    postflight: result.postflight,
    history: Object.freeze(history),
  });
}

module.exports = {
  WindowsInstallControllerError,
  createBoundedReadOnlyProcessAudit,
  mappedModuleOwners,
  planOwnedProcesses,
  probeRenameRoundTrip,
  runWindowsInstallTransaction,
  safeControllerErrorEvidence,
  safeModelCatalogWarmupError,
};
