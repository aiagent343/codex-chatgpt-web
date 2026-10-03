const path = require("node:path");
const { spawn } = require("node:child_process");

const SAFE_ERROR_CODES = new Set([
  "installer_exit_timeout",
  "installer_process_audit_failed",
  "installer_tree_settlement_failed",
  "installer_identity_unproved",
  "installer_tree_lineage_unproved",
  "installer_tree_termination_failed",
  "installer_spawn_failed",
  "installer_failed",
  "invalid_installer_lifecycle_contract",
]);

class WindowsInstallerLifecycleError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = "WindowsInstallerLifecycleError";
    this.code = code;
    this.details = details;
  }
}

function fail(code, message, details = null) {
  throw new WindowsInstallerLifecycleError(code, message, details);
}

function boundedInteger(value, fallback, { minimum, maximum, label }) {
  const resolved = value === undefined ? fallback : value;
  if (!Number.isInteger(resolved) || resolved < minimum || resolved > maximum) {
    fail("invalid_installer_lifecycle_contract",
      `${label} must be an integer from ${minimum} through ${maximum}`);
  }
  return resolved;
}

function normalizeAudit(value) {
  if (!value || value.queryCompleted !== true || !Array.isArray(value.processes)) {
    fail("installer_tree_settlement_failed", "Installer process audit was incomplete");
  }
  const seen = new Set();
  return value.processes.map((record, index) => {
    if (!record || !Number.isInteger(record.pid) || record.pid < 1
      || !Number.isInteger(record.parentPid) || record.parentPid < 0
      || !Number.isFinite(record.createdAtMs) || record.createdAtMs < 0
      || seen.has(record.pid)) {
      fail("installer_tree_settlement_failed", `Installer process audit row ${index} was invalid`);
    }
    seen.add(record.pid);
    return Object.freeze({
      pid: record.pid,
      parentPid: record.parentPid,
      createdAtMs: record.createdAtMs,
      executableName: typeof record.executablePath === "string"
        ? path.win32.basename(record.executablePath) : null,
    });
  });
}

function identityKey(identity) {
  return `${identity.pid}:${identity.createdAtMs}`;
}

function safeIdentity(record) {
  return Object.freeze({
    pid: record.pid,
    parentPid: record.parentPid,
    createdAtMs: record.createdAtMs,
    executableName: typeof record.executableName === "string" ? record.executableName : null,
  });
}

function boundedIdentities(value) {
  return Object.freeze((Array.isArray(value) ? value : [])
    .filter(record => record && Number.isInteger(record.pid) && record.pid > 0
      && Number.isInteger(record.parentPid) && record.parentPid >= 0
      && Number.isFinite(record.createdAtMs) && record.createdAtMs >= 0)
    .slice(0, 128)
    .map(safeIdentity));
}

function safeInstallerLifecycleError(error) {
  const details = error?.details ?? {};
  const signal = typeof details.signal === "string" && /^[A-Z0-9_-]{1,24}$/.test(details.signal)
    ? details.signal : null;
  return Object.freeze({
    name: error instanceof WindowsInstallerLifecycleError
      ? "WindowsInstallerLifecycleError" : "Error",
    code: SAFE_ERROR_CODES.has(error?.code) ? error.code : "installer_adapter_error",
    details: Object.freeze({
      installerName: typeof details.installerName === "string"
        && /^[^\\/:*?"<>|]{1,128}$/.test(details.installerName) ? details.installerName : null,
      timeoutMs: Number.isInteger(details.timeoutMs) ? details.timeoutMs : null,
      terminationTimeoutMs: Number.isInteger(details.terminationTimeoutMs)
        ? details.terminationTimeoutMs : null,
      dispatchCount: details.dispatchCount === 1 ? 1 : null,
      auditSamples: Number.isInteger(details.auditSamples) ? details.auditSamples : null,
      stableAbsentSamples: Number.isInteger(details.stableAbsentSamples)
        ? details.stableAbsentSamples : null,
      exitCode: Number.isInteger(details.exitCode) ? details.exitCode : null,
      signal,
      terminationAttempted: typeof details.terminationAttempted === "boolean"
        ? details.terminationAttempted : null,
      terminationCompleted: typeof details.terminationCompleted === "boolean"
        ? details.terminationCompleted : null,
      rootIdentity: boundedIdentities(details.rootIdentity ? [details.rootIdentity] : [])[0] ?? null,
      trackedIdentities: boundedIdentities(details.trackedIdentities),
      liveIdentities: boundedIdentities(details.liveIdentities),
      lineageUnproved: details.lineageUnproved === true,
      unprovedIdentities: boundedIdentities(details.unprovedIdentities),
      auditPhase: ["installer-root-identity", "installer-running", "installer-timeout-settlement"].includes(details.auditPhase)
        ? details.auditPhase : null,
      adapterCode: typeof details.adapterCode === "string"
        && /^[A-Z0-9_]{1,64}$/.test(details.adapterCode) ? details.adapterCode : null,
      adapterElapsedMs: Number.isFinite(details.adapterElapsedMs) && details.adapterElapsedMs >= 0
        ? details.adapterElapsedMs : null,
      adapterTimeoutMs: Number.isInteger(details.adapterTimeoutMs) && details.adapterTimeoutMs >= 1
        ? details.adapterTimeoutMs : null,
      adapterTerminationAttempted: typeof details.adapterTerminationAttempted === "boolean"
        ? details.adapterTerminationAttempted : null,
      adapterTerminationCompleted: typeof details.adapterTerminationCompleted === "boolean"
        ? details.adapterTerminationCompleted : null,
      adapterChildExitObserved: typeof details.adapterChildExitObserved === "boolean"
        ? details.adapterChildExitObserved : null,
    }),
  });
}

function emit(onEvidence, value) {
  if (onEvidence) onEvidence(Object.freeze(value));
}

function makeDetails(context, overrides = {}) {
  return Object.freeze({
    installerName: context.installerName,
    timeoutMs: context.timeoutMs,
    terminationTimeoutMs: context.terminationTimeoutMs,
    dispatchCount: 1,
    auditSamples: context.auditSamples,
    stableAbsentSamples: context.stableAbsentSamples,
    exitCode: context.exitCode,
    signal: context.signal,
    terminationAttempted: context.terminationAttempted,
    terminationCompleted: context.terminationCompleted,
    rootIdentity: context.rootIdentity,
    trackedIdentities: [...context.tracked.values()].map(safeIdentity),
    liveIdentities: context.liveIdentities,
    lineageUnproved: (context.lineageIssues?.size ?? 0) > 0,
    unprovedIdentities: [...(context.lineageIssues?.values() ?? [])].map(safeIdentity),
    ...overrides,
  });
}

function updateTracked(context, rows) {
  const byPid = new Map(rows.map(record => [record.pid, record]));
  // Unproved ancestry is sticky for this dispatch. Later absence cannot convert
  // a process we could not attribute into proof that the installer tree settled.
  context.lineageIssues ??= new Map();
  const quarantine = record => {
    const key = identityKey(record);
    if (context.lineageIssues.has(key)) return false;
    context.lineageIssues.set(key, safeIdentity(record));
    return true;
  };
  const sameEvidence = (known, observed) => known.parentPid === observed.parentPid
    && (!known.executableName || !observed.executableName
      || known.executableName.toLowerCase() === observed.executableName.toLowerCase());

  for (const record of rows) {
    const known = context.tracked.get(identityKey(record));
    if (known && !sameEvidence(known, record)) quarantine(record);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const record of rows) {
      const key = identityKey(record);
      if (context.tracked.has(key) || context.lineageIssues.has(key)) continue;
      if (record.pid === context.rootPid) {
        if (context.rootIdentity && context.rootIdentity.createdAtMs !== record.createdAtMs) continue;
        if (typeof record.executableName !== "string"
          || record.executableName.toLowerCase() !== context.installerName.toLowerCase()) continue;
        context.rootIdentity ??= safeIdentity(record);
        context.tracked.set(key, safeIdentity(record));
        changed = true;
        continue;
      }
      const possibleParents = [...context.tracked.values(), ...context.lineageIssues.values()]
        .filter(parent => parent.pid === record.parentPid && record.createdAtMs >= parent.createdAtMs);
      if (possibleParents.length === 0) continue; // Predates every relevant parent, or unrelated PID.
      const parent = byPid.get(record.parentPid);
      if (parent && parent.createdAtMs <= record.createdAtMs) {
        const parentKey = identityKey(parent);
        if (context.lineageIssues.has(parentKey)) {
          changed = quarantine(record) || changed;
        } else if (context.tracked.has(parentKey)) {
          // Co-observed exact parent instance, not any historical owner of its PID.
          context.tracked.set(key, safeIdentity(record));
          changed = true;
        }
        // A different current parent that predates this child proves this child
        // is outside the tracked lineage. Never borrow ownership from an old PID.
      } else {
        // First observed after its possible parent exited, or predating a reused
        // current parent: there is no proof which parent instance created it.
        changed = quarantine(record) || changed;
      }
    }
  }
  context.liveIdentities = [...context.tracked.values()]
    .filter(identity => byPid.get(identity.pid)?.createdAtMs === identity.createdAtMs)
    .map(safeIdentity);
}

function requireProvedLineage(context) {
  if ((context.lineageIssues?.size ?? 0) > 0) {
    fail("installer_tree_lineage_unproved",
      "Installer descendant ownership is unproved; automatic tree termination and settlement are refused",
      makeDetails(context));
  }
}

async function captureRootIdentity(context, capture) {
  let value;
  try {
    value = await capture(Object.freeze({
      phase: "installer-root-identity",
      readOnly: true,
      rootPid: context.rootPid,
    }));
  } catch (error) {
    const adapterCode = typeof error?.code === "string" && /^[A-Z0-9_]{1,64}$/.test(error.code)
      ? error.code : "UNKNOWN";
    const adapterElapsedMs = Number.isFinite(error?.details?.elapsedMs) && error.details.elapsedMs >= 0
      ? error.details.elapsedMs : null;
    const adapterTimeoutMs = Number.isInteger(error?.details?.timeoutMs) && error.details.timeoutMs >= 1
      ? error.details.timeoutMs : null;
    const adapterTerminationAttempted = error?.details?.terminationAttempted === true;
    const adapterTerminationCompleted = error?.details?.terminationCompleted === true;
    const adapterChildExitObserved = error?.details?.childExitObserved === true;
    fail("installer_process_audit_failed", "Installer root identity audit adapter failed closed",
      makeDetails(context, {
        auditPhase: "installer-root-identity", adapterCode, adapterElapsedMs, adapterTimeoutMs,
        adapterTerminationAttempted, adapterTerminationCompleted, adapterChildExitObserved,
      }));
  }
  if (!value || value.queryCompleted !== true || value.auditScope !== "installer-root-identity-only"
    || value.requestedPid !== context.rootPid || value.present !== true || !value.process) {
    fail("installer_identity_unproved", "Installer root identity capture returned no exact identity",
      makeDetails(context, { auditPhase: "installer-root-identity" }));
  }
  const rows = normalizeAudit({ queryCompleted: true, processes: [value.process] });
  const root = rows[0];
  if (root.pid !== context.rootPid || root.createdAtMs <= 0
    || typeof root.executableName !== "string"
    || root.executableName.toLowerCase() !== context.installerName.toLowerCase()) {
    fail("installer_identity_unproved", "Installer root PID, creation time, and executable identity did not match",
      makeDetails(context, { auditPhase: "installer-root-identity" }));
  }
  context.rootIdentity = safeIdentity(root);
  context.tracked.set(identityKey(root), safeIdentity(root));
  context.liveIdentities = [safeIdentity(root)];
  emit(context.onEvidence, {
    type: "installer-root-identity-captured",
    pid: root.pid,
    createdAtMs: root.createdAtMs,
    executableName: root.executableName,
    dispatchCount: 1,
  });
}

async function auditTree(context, auditProcesses, phase) {
  let value;
  try {
    value = await auditProcesses(Object.freeze({
      phase,
      readOnly: true,
      rootPid: context.rootPid,
    }));
  } catch (error) {
    const adapterCode = typeof error?.code === "string" && /^[A-Z0-9_]{1,64}$/.test(error.code)
      ? error.code : "UNKNOWN";
    const adapterElapsedMs = Number.isFinite(error?.details?.elapsedMs) && error.details.elapsedMs >= 0
      ? error.details.elapsedMs : null;
    const adapterTimeoutMs = Number.isInteger(error?.details?.timeoutMs) && error.details.timeoutMs >= 1
      ? error.details.timeoutMs : null;
    const adapterTerminationAttempted = error?.details?.terminationAttempted === true;
    const adapterTerminationCompleted = error?.details?.terminationCompleted === true;
    const adapterChildExitObserved = error?.details?.childExitObserved === true;
    fail("installer_process_audit_failed", "Installer process tree audit adapter failed closed",
      makeDetails(context, {
        auditPhase: phase, adapterCode, adapterElapsedMs, adapterTimeoutMs,
        adapterTerminationAttempted, adapterTerminationCompleted, adapterChildExitObserved,
      }));
  }
  const rows = normalizeAudit(value);
  context.auditSamples += 1;
  updateTracked(context, rows);
  requireProvedLineage(context);
  emit(context.onEvidence, {
    type: "installer-process-tree-sample",
    phase,
    auditSample: context.auditSamples,
    rootIdentityProved: context.rootIdentity !== null,
    trackedCount: context.tracked.size,
    liveCount: context.liveIdentities.length,
    rootExited: context.rootExited,
  });
}

async function proveAbsentAfterTermination(context, auditProcesses, sleep, now) {
  const deadline = now() + context.terminationTimeoutMs;
  let stableAbsent = 0;
  const maxSamples = Math.ceil(context.terminationTimeoutMs / context.pollMs) + 2;
  for (let sample = 0; sample < maxSamples && now() <= deadline; sample += 1) {
    await auditTree(context, auditProcesses, "installer-timeout-settlement");
    if (context.liveIdentities.length === 0) stableAbsent += 1;
    else stableAbsent = 0;
    if (stableAbsent >= context.requiredStableAbsentSamples) {
      context.stableAbsentSamples = stableAbsent;
      context.terminationCompleted = true;
      return;
    }
    await sleep(context.pollMs);
  }
  fail("installer_tree_termination_failed", "Installer process tree remained live after bounded termination", makeDetails(context));
}

function resettledLifecycleError(error, context) {
  const details = error?.details ?? {};
  const preserved = {};
  for (const key of [
    "auditPhase", "adapterCode", "adapterElapsedMs", "adapterTimeoutMs",
    "adapterTerminationAttempted", "adapterTerminationCompleted", "adapterChildExitObserved",
  ]) {
    if (details[key] !== undefined) preserved[key] = details[key];
  }
  return new WindowsInstallerLifecycleError(
    typeof error?.code === "string" ? error.code : "installer_process_audit_failed",
    error instanceof WindowsInstallerLifecycleError
      ? error.message : "Installer lifecycle failed after its process tree was safely settled",
    makeDetails(context, preserved),
  );
}

function completeProvedSettlement(context, stableAbsentSamples) {
  requireProvedLineage(context);
  context.stableAbsentSamples = stableAbsentSamples;
  context.terminationCompleted = true;
  if (context.exitCode !== 0) {
    fail("installer_failed", "Installer process tree settled with an unsuccessful exit", makeDetails(context));
  }
  const result = Object.freeze({
    exitCode: 0,
    lifecycleTracked: true,
    exactIdentityProved: true,
    treeSettled: true,
    installerIdentity: safeIdentity(context.rootIdentity),
    trackedIdentities: boundedIdentities([...context.tracked.values()]),
    auditSamples: context.auditSamples,
    stableAbsentSamples,
    dispatchCount: 1,
  });
  emit(context.onEvidence, {
    type: "installer-settled",
    exitCode: 0,
    trackedCount: result.trackedIdentities.length,
    auditSamples: result.auditSamples,
    stableAbsentSamples,
    dispatchCount: 1,
  });
  return result;
}

async function finishNaturalExitSettlement(context, options, stableAbsentSamples, sleep, now) {
  if (!context.rootExited || context.liveIdentities.length !== 0 || stableAbsentSamples < 1) return null;
  let stableAbsent = stableAbsentSamples;
  // The audit adapter owns its per-call deadline. Bound this tail by the exact number of
  // missing samples so a completed slow audit cannot consume a shorter outer wall clock.
  const remainingSamples = context.requiredStableAbsentSamples - stableAbsentSamples;
  for (let sample = 0; sample < remainingSamples; sample += 1) {
    try {
      await auditTree(context, options.auditProcesses, "installer-timeout-settlement");
    } catch (error) {
      await settleTrackedTreeAfterAuditFailure(context, options, sleep, now);
      throw resettledLifecycleError(error, context);
    }
    if (context.liveIdentities.length !== 0) return null;
    stableAbsent += 1;
    if (stableAbsent < context.requiredStableAbsentSamples) await sleep(context.pollMs);
  }
  return completeProvedSettlement(context, stableAbsent);
}

async function settleTrackedTreeAfterAuditFailure(context, options, sleep, now) {
  requireProvedLineage(context);
  if (!context.rootIdentity || context.terminationCompleted) return;
  context.terminationAttempted = true;
  const identities = context.liveIdentities.length > 0
    ? [...context.liveIdentities]
    : [context.rootIdentity];
  let termination;
  try {
    termination = await options.terminateIdentities(Object.freeze(
      identities.sort((left, right) => right.createdAtMs - left.createdAtMs)));
  } catch {
    fail("installer_tree_termination_failed",
      "Installer process tree could not be settled after an audit failure", makeDetails(context));
  }
  if (!termination || termination.terminated !== true) {
    fail("installer_tree_termination_failed",
      "Installer process tree termination was not proved after an audit failure", makeDetails(context));
  }
  try {
    await proveAbsentAfterTermination(context, options.auditProcesses, sleep, now);
  } catch {
    fail("installer_tree_termination_failed",
      "Installer process tree absence could not be proved after an audit failure",
      makeDetails(context));
  }
}

async function runTrackedWindowsInstaller(options = {}) {
  if (typeof options.auditProcesses !== "function" || typeof options.terminateIdentities !== "function"
    || (options.captureRootIdentity !== undefined && typeof options.captureRootIdentity !== "function")
    || (options.spawnImpl !== undefined && typeof options.spawnImpl !== "function")
    || (options.sleep !== undefined && typeof options.sleep !== "function")
    || (options.now !== undefined && typeof options.now !== "function")
    || (options.onEvidence !== undefined && options.onEvidence !== null
      && typeof options.onEvidence !== "function")) {
    fail("invalid_installer_lifecycle_contract", "Installer lifecycle callbacks must be functions");
  }
  if (typeof options.installerPath !== "string" || !path.win32.isAbsolute(options.installerPath)
    || !Array.isArray(options.args)) {
    fail("invalid_installer_lifecycle_contract", "installerPath and args are required");
  }
  const timeoutMs = boundedInteger(options.timeoutMs, 180_000, {
    minimum: 1, maximum: 900_000, label: "timeoutMs",
  });
  const terminationTimeoutMs = boundedInteger(options.terminationTimeoutMs, 30_000, {
    minimum: 1, maximum: 120_000, label: "terminationTimeoutMs",
  });
  const pollMs = boundedInteger(options.pollMs, 250, {
    minimum: 1, maximum: 10_000, label: "pollMs",
  });
  const requiredStableAbsentSamples = boundedInteger(options.stableAbsentSamples, 2, {
    minimum: 2, maximum: 5, label: "stableAbsentSamples",
  });
  const sleep = options.sleep ?? (delayMs => new Promise(resolve => setTimeout(resolve, delayMs)));
  const now = options.now ?? Date.now;
  const spawnImpl = options.spawnImpl ?? spawn;
  const context = {
    installerName: path.win32.basename(options.installerPath),
    timeoutMs,
    terminationTimeoutMs,
    pollMs,
    requiredStableAbsentSamples,
    stableAbsentSamples: 0,
    auditSamples: 0,
    rootPid: null,
    rootIdentity: null,
    rootExited: false,
    exitCode: null,
    signal: null,
    terminationAttempted: false,
    terminationCompleted: false,
    tracked: new Map(),
    liveIdentities: [],
    onEvidence: options.onEvidence ?? null,
  };

  let child;
  try {
    child = spawnImpl(options.installerPath, options.args, {
      windowsHide: true,
      stdio: "ignore",
      env: options.env,
    });
  } catch {
    fail("installer_spawn_failed", "Installer could not be started", makeDetails(context));
  }
  if (!child || !Number.isInteger(child.pid) || child.pid < 1
    || typeof child.once !== "function") {
    fail("installer_identity_unproved", "Installer did not expose a trackable process identity", makeDetails(context));
  }
  context.rootPid = child.pid;
  emit(context.onEvidence, {
    type: "installer-dispatched",
    installerName: context.installerName,
    pid: context.rootPid,
    dispatchCount: 1,
  });
  child.once("error", () => {
    context.rootExited = true;
    context.exitCode = null;
    context.signal = "SPAWN_ERROR";
  });
  child.once("close", (exitCode, signal) => {
    context.rootExited = true;
    context.exitCode = Number.isInteger(exitCode) ? exitCode : null;
    context.signal = typeof signal === "string" ? signal : null;
  });

  if (options.captureRootIdentity) {
    await captureRootIdentity(context, options.captureRootIdentity);
  }

  const deadline = now() + timeoutMs;
  let stableAbsent = 0;
  const maxSamples = Math.ceil(timeoutMs / pollMs) + 2;
  for (let sample = 0; sample < maxSamples && now() <= deadline; sample += 1) {
    try {
      await auditTree(context, options.auditProcesses, "installer-running");
    } catch (error) {
      await settleTrackedTreeAfterAuditFailure(context, options, sleep, now);
      throw resettledLifecycleError(error, context);
    }
    if (!context.rootIdentity) {
      if (context.rootExited) {
        fail("installer_identity_unproved", "Installer exited before its exact identity was proved", makeDetails(context));
      }
    } else if (context.rootExited && context.liveIdentities.length === 0) {
      stableAbsent += 1;
      if (stableAbsent >= requiredStableAbsentSamples) {
        return completeProvedSettlement(context, stableAbsent);
      }
    } else {
      stableAbsent = 0;
    }
    await sleep(pollMs);
  }

  if (!context.rootIdentity) {
    fail("installer_identity_unproved", "Installer exact PID and creation time were not proved before timeout",
      makeDetails(context));
  }
  const naturallySettled = await finishNaturalExitSettlement(context, options, stableAbsent, sleep, now);
  if (naturallySettled) return naturallySettled;
  if (context.liveIdentities.length === 0) {
    fail("installer_tree_settlement_failed",
      "Installer process tree absence was not stable enough to prove settlement", makeDetails(context));
  }
  context.terminationAttempted = true;
  let termination;
  try {
    termination = await options.terminateIdentities(Object.freeze(
      [...context.liveIdentities].sort((left, right) => right.createdAtMs - left.createdAtMs)));
  } catch {
    fail("installer_tree_termination_failed", "Installer process tree termination adapter failed",
      makeDetails(context));
  }
  if (!termination || termination.terminated !== true) {
    fail("installer_tree_termination_failed", "Installer process tree termination was not proved",
      makeDetails(context));
  }
  await proveAbsentAfterTermination(context, options.auditProcesses, sleep, now);
  fail("installer_exit_timeout", "Installer process tree exceeded its bounded settlement deadline",
    makeDetails(context));
}

module.exports = {
  WindowsInstallerLifecycleError,
  runTrackedWindowsInstaller,
  safeInstallerLifecycleError,
};
