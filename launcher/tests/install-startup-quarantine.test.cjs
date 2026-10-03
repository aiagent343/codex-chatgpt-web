const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const vm = require("node:vm");
const { isDeepStrictEqual } = require("node:util");
const checkpoint = require("../electron/recovery-checkpoint.cjs");
const { checkpointSample } = require("./helpers/recovery-checkpoint-fixture.cjs");

test("install controller quarantines original startup cleanup uncertainty before rollback effects", async () => {
  const denied = () => { throw new Error("UNADMITTED_REAL_SIDE_EFFECT"); };
  const deniedFs = new Proxy({}, { get: () => denied });
  const load = (name, imports) => {
    const source = fs.readFileSync(path.join(__dirname, "../electron", name), "utf8");
    const module = { exports: {} };
    // Whole original CJS source in a VM wrapper, same JS realm for pure validators.
    // This is explicit delegate isolation, not an OS or hostile-code sandbox.
    const factory = new vm.Script("(function(require,module,exports,process,setTimeout,clearTimeout){\n" + source + "\n})",
      { filename: name }).runInThisContext();
    factory(name => { assert(Object.hasOwn(imports, name), name); return imports[name]; },
      module, module.exports, Object.freeze({ platform: "win32" }), denied, denied);
    return module.exports;
  };
  const ownership = load("system-browser-ownership.cjs", {
    "node:path": path, "node:child_process": { spawnSync: denied },
  });
  const lifecycle = load("windows-installer-lifecycle.cjs", {
    "node:path": path, "node:child_process": { spawn: denied },
  });
  const installation = crypto.randomUUID();
  const identity = { sourceCommit: "a".repeat(40), buildId: "b".repeat(64), bundleId: "c".repeat(64) };
  const baseline = checkpoint.prepareRecoveryCheckpoint(checkpointSample({ operationIdentity: installation,
    boundary: "prepare", expectedIdentity: identity }),
  { operationIdentity: installation, boundary: "prepare", expectedIdentity: identity, nowMs: Date.now() });
  const sha = text => crypto.createHash("sha256").update(text).digest("hex");
  const operation = phase => "recovery-" + sha(installation + ":" + phase);
  const plans = {}, memory = new Map(), calls = [], events = [];
  const primary = new Error("fixture original owner confirmation failure");
  const abortError = new Error("fixture original abort cleanup uncertainty");
  let owner, drained = false;
  const policy = {
    RECOVERY_DEPENDENCY: "BROWSER_RECOVERY_DEPENDENCY", DEFERRED_STARTUP: "DEFER_BROWSER_RECOVERY",
    loadLauncherCheckpointPreparation: denied,
    inspectLauncherCheckpointAdmission(admission, confirmation) {
      return { phase: confirmation.phase, installationOperationIdentity: installation,
        checkpointReceipt: { stateSha256: baseline.stateSha256, runtimeSha256: baseline.runtimeSha256 } };
    },
    async prepareLauncherCheckpointAdmission() { calls.push("prepare-startup-admission"); },
  };
  for (const phase of ["candidate", "rollback", "previous-runtime"]) {
    const admission = { verifyRecoveryPreparation() {}, recoveryDatabaseCheckpoint: "fixture-db",
      recoveryStorageCheckpoint: "fixture-storage" };
    plans[phase] = { preparationAdmission: admission,
      runtimeSupervisor: {
        recoveryOwnerOperationIdentity: operation(phase), ...admission,
        async beginRecoveryStartup(value) {
          assert.equal(value, operation(phase)); assert.equal(phase, "candidate");
          calls.push("begin-candidate"); this.daemon = { fixtureOnly: true }; owner = { fixtureOnly: true };
          return { owner, ready: Promise.resolve({ fixtureOnly: true }) };
        },
        async abortRecoveryStartup(value, heldOwner) {
          assert.equal(value, operation(phase)); assert.equal(heldOwner, owner);
          calls.push("abort-candidate"); this.daemon = null; throw abortError;
        },
      },
      startupOptions: { hidden: true, startupMode: "DEFER_BROWSER_RECOVERY", operationIdentity: operation(phase),
        installationOperationIdentity: installation, phase, checkpointStateSha256: baseline.stateSha256,
        checkpointRuntimeSha256: baseline.runtimeSha256, startupPlanSha256: sha("plan:" + phase) },
      confirmationOptions: { operationIdentity: operation(phase), installationOperationIdentity: installation,
        phase, userData: "C:\\fixture-only", runtimeRoot: "C:\\fixture-only\\runtime",
        configPath: "C:\\fixture-only\\config.json", launchPins: [], parserCapsule: {} },
    };
  }
  const recovery = load("windows-recovery-startup-adapters.cjs", {
    "node:fs": { existsSync: name => memory.has(name), readFileSync: denied,
      writeFileSync(name, text, options) { assert.equal(options.flag, "wx"); assert(!memory.has(name)); memory.set(name, text); } },
    "node:path": path.win32, "node:util": { isDeepStrictEqual },
    "./recovery-startup-policy.cjs": policy,
    "./windows-recovery-owner-controller.cjs": { confirmWindowsRecoveryOwner() { calls.push("confirm-candidate"); throw primary; } },
    "./recovery-checkpoint-reader.cjs": { readRecoveryStartupCheckpoint() {
      return { databaseCheckpointSha256: "fixture-db", storageCheckpointSha256: "fixture-storage",
        state: checkpointSample({ operationIdentity: installation, boundary: "prepare", expectedIdentity: identity }).before };
    } },
    "./recovery-checkpoint.cjs": checkpoint,
  });
  const concrete = recovery.createWindowsRecoveryStartupAdapters(plans);
  const controller = load("windows-install-controller.cjs", {
    "node:fs": deniedFs, "node:path": path, "node:crypto": crypto,
    "./install-integrity.cjs": { verifyInstalledPayload() { calls.push("verify-fake-payload"); return { payloadFiles: 1 }; } },
    "./windows-installer-lifecycle.cjs": lifecycle, "./system-browser-ownership.cjs": ownership,
    "./recovery-startup-policy.cjs": policy, "./recovery-checkpoint.cjs": checkpoint,
    "./windows-recovery-startup-adapters.cjs": recovery,
    "./windows-recovery-owner-controller.cjs": { confirmWindowsRecoveryOwner: denied },
  });
  const main = "C:\\fixture-only\\program\\runtime.exe";
  const readiness = locked => ({ providerReady: true, workbenchReady: true, browserReady: false,
    authReady: false, modelReady: false, dedicatedBrowserReady: false, historyUnchanged: true,
    uninstallRegistryReady: true, managedPointerReady: true, sqliteIntegrity: "ok",
    sourceProvenanceReady: true, packageProvenanceReady: true, rollbackReady: true, rollbackStateReady: true,
    rollbackManifestReady: true, rollbackProgramReady: true, rollbackManagedReady: true,
    rollbackPayloadShaVerified: true, schemaReady: true, maintenanceLockPresent: locked, maintenanceLockOwned: locked,
    activeTurns: 0, activeMissions: 0, activeRecoveries: 0, staleLeases: 0, orphanAttempts: 0,
    activeAttempts: 0, validLeases: 0, outbox: 0, currentUnknown: 0, currentAmbiguous: 0, visibleOwnedWindowCount: 0 });
  const adapters = {
    preflight: async value => readiness(value.locked),
    listProcesses: async () => ({ queryCompleted: true, moduleAuditComplete: true,
      processes: drained ? [] : [{ pid: 11, parentPid: 1, createdAtMs: 110, executablePath: main,
        commandLine: "fixture-only", modules: [] }] }),
    readBrowserOwnership: async () => ({ complete: true, processes: [], listeners: [] }),
    verifyPreparedActivation: async value => ({ ...value, prepared: true }),
    readRecoveryCheckpoint: async value => checkpointSample(value),
    verifyPreparedStartup: async value => ({ ...value, prepared: true, method: "launcher_deferred",
      byteIdentityVerified: true, planSha256: sha("plan:" + value.phase), identity: value.expectedIdentity,
      browserStartupActions: 0, automaticSetupActions: 0, modelWarmupRequests: 0 }),
    claimOperationIdentity: async value => { assert.equal(value, installation); calls.push("claim-installation"); return true; },
    acquireMaintenanceLock: async () => { calls.push("lock"); },
    releaseMaintenanceLock: async () => { calls.push("unlock"); },
    stopProcesses: async (pids, value) => { assert.deepEqual([...pids], [11]); assert.equal(value.operationIdentity, installation);
      calls.push("fake-initial-drain"); drained = true; return { exactIdentitiesChecked: true, operationIdentity: installation }; },
    waitForProcessExit: async () => [],
    runInstaller: async () => { calls.push("fake-installer"); return { exitCode: 0, lifecycleTracked: true,
      exactIdentityProved: true, treeSettled: true, dispatchCount: 1, auditSamples: 2,
      installerIdentity: { pid: 30, createdAtMs: 300 } }; },
    materializeCandidate: async () => { calls.push("fake-materialize"); return { ok: true }; },
    activateCandidate: async () => { calls.push("fake-activate"); return { ok: true }; },
    stopNewRuntime: async () => { calls.push("stop-new-without-proof"); },
    beginRollbackTransition: async () => { calls.push("consume-rollback"); return { status: "CONSUMING", operationIdentity: installation }; },
    rollback: async () => { calls.push("rollback-files"); },
    restoreRollbackRegistry: async () => { calls.push("rollback-registry"); return { restored: true, writeCount: 0 }; },
    warmModelCatalog: denied, postflight: denied, verifyStartupHandoff: denied,
    verifyPreviousRuntime: denied, verifyRollback: denied, completeRollbackTransition: denied,
  };
  let failure;
  try {
    await controller.runWindowsInstallTransaction({ mode: "INSTALL", purpose: "BROWSER_RECOVERY_DEPENDENCY",
      startupMode: "DEFER_BROWSER_RECOVERY", operationIdentity: installation, expectedIdentity: identity,
      previousIdentity: identity, browserSession: { executable: "C:\\fixture-only\\chrome.exe",
        profilePath: "C:\\fixture-only\\profile", port: 55555, saved: null },
      expectedPayloadFiles: 1, payloadRoot: "C:\\fixture-only\\payload", installedRoot: "C:\\fixture-only\\program",
      stagedRoot: "C:\\fixture-only\\stage", requiredRelativePaths: ["runtime.exe"], allowedInstalledExtras: [],
      expectedInstalledExtraSha256: {}, stoppableExecutablePaths: [main],
      preservedCommandMarkers: ["C:\\fixture-only\\profile"], requiredModulePaths: [main],
      adapters, recoveryStartupAdapters: concrete, onStateChange: value => events.push(value),
      probeRenameRoundTrip: async values => values.map(value => ({ path: value, released: true })),
    });
  } catch (error) { failure = error; }
  const records = [...memory].map(([name, text]) => ({ name, text, value: JSON.parse(text) }));
  const failed = records.find(x => x.name.endsWith("-adapter-failed.json"));
  assert.equal(failed?.value.cleanupProved, false, "fault must reach the actual adapter cleanup-unknown rejection");
  assert.equal(failed.value.replayAllowed, false);
  const observation = { calls, events, records, code: failure?.code, details: failure?.details,
    causeCode: failure?.cause?.code || null, primaryRetained: failure?.cause?.cause === primary,
    scope: "Actual whole controller and startup adapter, real pure checkpoint/browser validators; all OS evidence and side-effect delegates synthetic" };
  console.log("INSTALL_QUARANTINE_OBSERVATION_BASE64 " + Buffer.from(JSON.stringify(observation)).toString("base64"));
  for (const name of ["stop-new-without-proof", "consume-rollback", "rollback-files", "rollback-registry", "unlock"])
    assert(!calls.includes(name), "unproved startup cleanup must prohibit subsequent effect: " + name);
  assert.equal(calls.filter(x => x === "begin-candidate").length, 1);
  assert.equal(calls.filter(x => x === "abort-candidate").length, 1);
  assert.equal(failure.code, "recovery_startup_cleanup_unproved");
  assert.equal(failure.details.lockRetainedForSafety, true);
  assert.equal(failure.cause.code, "recovery_startup_cleanup_unproved");
  assert.equal(failure.cause.cause, primary);
  assert.equal(Object.getOwnPropertyDescriptor(failure, "cause").enumerable, false);
  assert(events.some(e => e.state === "ROLLBACK_BLOCKED_RECOVERY_STARTUP_UNSETTLED"));
  assert(events.some(e => e.state === "LOCK_RETAINED_UNPROVED_SETTLEMENT"));
  assert.equal(events.at(-1).state, "FAILED_CLOSED");
});
