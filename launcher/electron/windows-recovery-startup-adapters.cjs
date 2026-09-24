const fs = require("node:fs");
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const { loadLauncherCheckpointPreparation, inspectLauncherCheckpointAdmission,
  prepareLauncherCheckpointAdmission } = require("./recovery-startup-policy.cjs");
const { confirmWindowsRecoveryOwner } = require("./windows-recovery-owner-controller.cjs");
const { readRecoveryStartupCheckpoint } = require("./recovery-checkpoint-reader.cjs");
const { digest } = require("./recovery-checkpoint.cjs");
const need = value => { if (!value) throw new Error("Recovery startup adapter failed closed"); };
const phases = { candidate: "startRuntime", rollback: "startRollbackRuntime", "previous-runtime": "restorePreviousRuntime" };
const concreteAdapters = new WeakSet();
const keys = ["hidden", "startupMode", "operationIdentity", "installationOperationIdentity", "phase",
  "checkpointStateSha256", "checkpointRuntimeSha256", "startupPlanSha256"];
const bounded = async (promise, deadline) => {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("Recovery startup readiness timed out")), Math.max(1, deadline - Date.now()));
  })]); } finally { clearTimeout(timer); }
};

// Concrete adapters for the existing installation controller. Supervisors retain
// all spawn/health/cleanup responsibilities; the adapter supplies no tool execution.
function createWindowsRecoveryStartupAdapters(plans) {
  need(process.platform === "win32" && plans && Object.keys(plans).sort().join() === Object.keys(phases).sort().join());
  const entries = Object.entries(phases).map(([phase, method]) => {
    const plan = plans[phase], expected = structuredClone(plan?.startupOptions);
    need(expected && Object.keys(expected).sort().join() === [...keys].sort().join()
      && expected.phase === phase && expected.hidden === true && expected.startupMode === "DEFER_BROWSER_RECOVERY"
      && [expected.checkpointStateSha256, expected.checkpointRuntimeSha256, expected.startupPlanSha256]
        .every(v => typeof v === "string" && /^[a-f0-9]{64}$/i.test(v)));
    const supervisor = plan.runtimeSupervisor, confirmation = { ...plan.confirmationOptions,
      launchPins: structuredClone(plan.confirmationOptions?.launchPins),
      parserCapsule: structuredClone(plan.confirmationOptions?.parserCapsule) };
    need(supervisor && typeof supervisor.beginRecoveryStartup === "function" && typeof supervisor.abortRecoveryStartup === "function"
      && supervisor.recoveryOwnerOperationIdentity === expected.operationIdentity
      && confirmation.operationIdentity === expected.operationIdentity && confirmation.phase === phase
      && confirmation.installationOperationIdentity === expected.installationOperationIdentity
      && confirmation.readRuntimeIdentity === undefined && confirmation.owner === undefined);
    const admission = plan.preparationAdmission;
    const prepared = admission || loadLauncherCheckpointPreparation({ policy: { deferred: true, operationIdentity: expected.operationIdentity },
      userData: confirmation.userData, runtimeRoot: confirmation.runtimeRoot, configPath: confirmation.configPath });
    const prefix = path.join(confirmation.userData, `recovery-dependency-owner-${expected.operationIdentity}`);
    const baseline = admission ? inspectLauncherCheckpointAdmission(admission, confirmation)
      : JSON.parse(fs.readFileSync(path.join(confirmation.userData, `recovery-dependency-prepared-${expected.operationIdentity}.json`), "utf8"));
    if (admission) need(supervisor.verifyRecoveryPreparation === admission.verifyRecoveryPreparation
      && supervisor.recoveryDatabaseCheckpoint === admission.recoveryDatabaseCheckpoint
      && supervisor.recoveryStorageCheckpoint === admission.recoveryStorageCheckpoint);
    need(baseline.phase === phase && baseline.installationOperationIdentity === expected.installationOperationIdentity
      && baseline.checkpointReceipt.stateSha256 === expected.checkpointStateSha256
      && baseline.checkpointReceipt.runtimeSha256 === expected.checkpointRuntimeSha256);
    const verifyCheckpointBoundary = () => {
      prepared.verifyRecoveryPreparation();
      const current = readRecoveryStartupCheckpoint(confirmation);
      need(current.databaseCheckpointSha256 === prepared.recoveryDatabaseCheckpoint
        && current.storageCheckpointSha256 === prepared.recoveryStorageCheckpoint
        && digest(current.state) === expected.checkpointStateSha256);
    };
    return { phase, method, expected, supervisor, confirmation, prepared, admission, prefix, verifyCheckpointBoundary, consumed: false };
  });
  need(new Set(entries.map(e => e.expected.installationOperationIdentity)).size === 1
    && new Set(entries.map(e => e.expected.operationIdentity)).size === 3);
  let inFlight = false, unsafe = false;
  const result = Object.freeze(Object.fromEntries(entries.map(entry => [entry.method, async value => {
    need(!unsafe && !inFlight && !entry.consumed && isDeepStrictEqual(value, entry.expected));
    value = entry.expected;
    need(!entries.some(e => e.supervisor.daemon || e.supervisor.tunnel));
    for (const suffix of ["-adapter-claim.json", "-controller-claim.json", "-request.json", "-rejected.json"])
      need(!fs.existsSync(entry.prefix + suffix));
    entry.consumed = true; inFlight = true;
    let launch, confirmationPending;
    const cancellation = new AbortController();
    try {
      if (entry.admission) await prepareLauncherCheckpointAdmission(entry.admission, entry.confirmation);
      entry.verifyCheckpointBoundary();
      fs.writeFileSync(entry.prefix + "-adapter-claim.json", JSON.stringify({ phase: entry.phase,
        operationIdentity: value.operationIdentity, replayAllowed: false }) + "\n", { flag: "wx" });
      launch = await entry.supervisor.beginRecoveryStartup(value.operationIdentity);
      confirmationPending = confirmWindowsRecoveryOwner({ ...entry.confirmation, owner: launch.owner, signal: cancellation.signal });
      // A dead child cannot produce an owner request. Do not spend the request
      // deadline waiting for it or allow a late confirmation after cleanup.
      const failedStartup = launch.ready.then(() => new Promise(() => {}));
      const confirmation = await Promise.race([confirmationPending, failedStartup]);
      const runtime = await bounded(launch.ready, launch.owner.spawnedAfterMs + 45_000);
      need(Date.now() < launch.owner.spawnedAfterMs + 45_000 && runtime?.status === "ready" && runtime.daemonPid === launch.owner.pid
        && entry.supervisor.daemon?.pid === launch.owner.pid && confirmation.servicePid === launch.owner.pid);
      // The child retains its SQLite writer exclusion. Re-read the pinned history
      // and full storage scope AFTER awaited readiness, not just before startup.
      // This is boundary validation, not a fence against arbitrary external writes
      // or permission to accept tasks. No await may separate it from this return.
      entry.verifyCheckpointBoundary();
      need(Date.now() < launch.owner.spawnedAfterMs + 45_000);
      return Object.freeze({ ...runtime, phase: entry.phase, operationIdentity: value.operationIdentity,
        ownerConfirmation: confirmation, checkpointRevalidated: true, liveBrowserVerified: false, productionPermission: false });
    } catch (error) {
      cancellation.abort();
      let confirmationSettled = true;
      if (confirmationPending) {
        try { await bounded(confirmationPending.catch(() => null), Date.now() + 7_000); }
        catch { confirmationSettled = false; }
      }
      let cleanupProved = !launch && !entry.supervisor.daemon;
      if (launch) {
        try {
          await entry.supervisor.abortRecoveryStartup(value.operationIdentity, launch.owner);
          await bounded(launch.ready.then(() => null, () => null), Date.now() + 5_000);
          cleanupProved = !entry.supervisor.daemon && confirmationSettled;
        } catch { cleanupProved = false; }
      }
      if (!cleanupProved) unsafe = true;
      let failureCause = error;
      try {
        fs.writeFileSync(entry.prefix + "-adapter-failed.json", JSON.stringify({ phase: entry.phase,
          operationIdentity: value.operationIdentity, cleanupProved, replayAllowed: false }) + "\n", { flag: "wx" });
      } catch (recordError) {
        failureCause = new AggregateError([error, recordError],
          "Recovery startup failed and failure recording failed", { cause: error });
      }
      const failure = new Error("Recovery startup adapter failed closed; no automatic replay", { cause: failureCause });
      failure.code = cleanupProved ? "recovery_startup_failed_settled" : "recovery_startup_cleanup_unproved";
      throw failure;
    } finally { inFlight = false; }
  }])));
  concreteAdapters.add(result);
  return result;
}
module.exports = { createWindowsRecoveryStartupAdapters, isWindowsRecoveryStartupAdapters: value => concreteAdapters.has(value) };
