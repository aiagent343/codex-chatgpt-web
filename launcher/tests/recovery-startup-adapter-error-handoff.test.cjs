const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { randomUUID } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");

test("startup adapter retains the supervisor rejection without reopening failed phases", async () => {
  const denied = () => { throw new Error("UNADMITTED_NATIVE_OR_DISK_DELEGATE"); };
  const unavailable = new Proxy(Object.create(null), { get: () => denied });
  const timers = new Set();
  const source = name => fs.readFileSync(path.join(__dirname, "../electron", name), "utf8");
  const supervisorImports = new Set(["node:fs", "node:net", "node:path", "node:child_process",
    "./atomic-file.cjs", "./logging.cjs", "./process-tree.cjs", "./runtime-command.cjs",
    "./system-proxy.cjs", "./codex-binary-authority.cjs"]);
  const supervisorContext = vm.createContext({ module: { exports: {} }, Error, AggregateError,
    process: Object.freeze({ platform: "win32" }),
    require(name) { assert(supervisorImports.has(name)); return unavailable; },
    setTimeout(callback, milliseconds) {
      assert.equal(milliseconds, 45_000); const token = {}; timers.add(token); return token;
    },
    clearTimeout(token) { assert(timers.delete(token)); },
  });
  new vm.Script(source("runtime-supervisor.cjs"), { filename: "runtime-supervisor.cjs" })
    .runInContext(supervisorContext);
  const { RuntimeSupervisor } = supervisorContext.module.exports;
  const primary = new Error("fixture original capture rejection");
  const cleanup = new Error("fixture original cleanup rejection");
  const calls = { start: 0, stop: 0, abort: 0, confirm: 0, prepare: 0 };
  const files = new Map();
  const plans = {};
  const installation = randomUUID();
  const stateHash = "a".repeat(64), runtimeHash = "b".repeat(64), planHash = "c".repeat(64);
  let beginRejection;
  for (const phase of ["candidate", "rollback", "previous-runtime"]) {
    const operation = randomUUID();
    const admission = { verifyRecoveryPreparation() {},
      recoveryDatabaseCheckpoint: "fixture-database", recoveryStorageCheckpoint: "fixture-storage" };
    const supervisor = Object.create(RuntimeSupervisor.prototype);
    Object.assign(supervisor, {
      recoveryDependency: true, recoveryOwnerOperationIdentity: operation,
      verifyRecoveryPreparation: admission.verifyRecoveryPreparation,
      recoveryDatabaseCheckpoint: admission.recoveryDatabaseCheckpoint,
      recoveryStorageCheckpoint: admission.recoveryStorageCheckpoint,
      startIfConfigured() {
        assert.equal(phase, "candidate"); calls.start += 1;
        this.daemon = { fixtureOnly: true }; return Promise.reject(primary);
      },
      async stopChild(kind) { assert.equal(kind, "daemon"); calls.stop += 1; throw cleanup; },
      async abortRecoveryStartup() { calls.abort += 1; denied(); },
      async beginRecoveryStartup(value) {
        try { return await RuntimeSupervisor.prototype.beginRecoveryStartup.call(this, value); }
        catch (error) { beginRejection = error; throw error; }
      },
    });
    plans[phase] = { runtimeSupervisor: supervisor, preparationAdmission: admission,
      startupOptions: { hidden: true, startupMode: "DEFER_BROWSER_RECOVERY", operationIdentity: operation,
        installationOperationIdentity: installation, phase, checkpointStateSha256: stateHash,
        checkpointRuntimeSha256: runtimeHash, startupPlanSha256: planHash },
      confirmationOptions: { operationIdentity: operation, installationOperationIdentity: installation,
        phase, userData: "C:\\fixture-memory-only", runtimeRoot: "C:\\fixture-memory-only\\runtime",
        configPath: "C:\\fixture-memory-only\\config.json", launchPins: [], parserCapsule: {} } };
  }
  const dependencies = {
    "node:fs": {
      existsSync: name => files.has(name),
      writeFileSync(name, value, options) {
        assert.equal(options.flag, "wx"); assert(!files.has(name)); files.set(name, value);
      },
      readFileSync: denied,
    },
    "node:path": path.win32,
    "node:util": { isDeepStrictEqual },
    "./recovery-startup-policy.cjs": {
      loadLauncherCheckpointPreparation: denied,
      inspectLauncherCheckpointAdmission(admission, confirmation) {
        return { phase: confirmation.phase, installationOperationIdentity: installation,
          checkpointReceipt: { stateSha256: stateHash, runtimeSha256: runtimeHash } };
      },
      async prepareLauncherCheckpointAdmission() { calls.prepare += 1; },
    },
    "./windows-recovery-owner-controller.cjs": {
      confirmWindowsRecoveryOwner() { calls.confirm += 1; denied(); },
    },
    "./recovery-checkpoint-reader.cjs": {
      readRecoveryStartupCheckpoint: () => ({ databaseCheckpointSha256: "fixture-database",
        storageCheckpointSha256: "fixture-storage", state: { fixtureOnly: true } }),
    },
    "./recovery-checkpoint.cjs": { digest: () => stateHash },
  };
  const adapterContext = vm.createContext({ module: { exports: {} }, Error, AggregateError,
    AbortController, structuredClone, process: Object.freeze({ platform: "win32" }),
    setTimeout: denied, clearTimeout: denied,
    require(name) { assert(Object.hasOwn(dependencies, name)); return dependencies[name]; },
  });
  new vm.Script(source("windows-recovery-startup-adapters.cjs"), { filename: "windows-recovery-startup-adapters.cjs" })
    .runInContext(adapterContext);
  const api = adapterContext.module.exports;
  const adapters = api.createWindowsRecoveryStartupAdapters(plans);
  assert(api.isWindowsRecoveryStartupAdapters(adapters));
  let rejected;
  try { await adapters.startRuntime(plans.candidate.startupOptions); }
  catch (error) { rejected = error; }
  assert(beginRejection instanceof AggregateError);
  assert.equal(beginRejection.cause, primary);
  assert.equal(beginRejection.errors[0], primary);
  assert.equal(beginRejection.errors[1], cleanup);
  assert.equal(rejected.code, "recovery_startup_cleanup_unproved");
  assert.equal(rejected.message, "Recovery startup adapter failed closed; no automatic replay");
  const records = [...files].map(([name, text]) => ({ name, text, parsed: JSON.parse(text) }));
  assert.equal(records.length, 2);
  const failed = records.find(record => record.name.endsWith("-adapter-failed.json"));
  assert.equal(failed.parsed.cleanupProved, false);
  assert.equal(failed.parsed.replayAllowed, false);
  const capturedRejection = beginRejection;
  for (const [phase, method] of Object.entries({ candidate: "startRuntime", rollback: "startRollbackRuntime",
    "previous-runtime": "restorePreviousRuntime" })) {
    await assert.rejects(adapters[method](plans[phase].startupOptions), /failed closed/);
  }
  assert.equal(beginRejection, capturedRejection);
  assert.deepEqual(calls, { start: 1, stop: 1, abort: 0, confirm: 0, prepare: 1 });
  assert.equal(files.size, 2);
  assert.equal(timers.size, 0);
  console.log("ADAPTER_HANDOFF_OBSERVATION " + JSON.stringify({
    wrappedCode: rejected.code, wrappedMessage: rejected.message,
    causeIsOriginalSupervisorRejection: rejected.cause === capturedRejection,
    originalPrimaryRetainedBySupervisor: capturedRejection.errors[0] === primary,
    originalCleanupRetainedBySupervisor: capturedRejection.errors[1] === cleanup,
    calls, records, noNewPhaseCalls: true, fakeTimersRemaining: timers.size,
    scope: "Two whole production modules with fake lifecycle/checkpoint/FS delegates; no native or disk publication",
  }));
  assert.equal(rejected.cause, capturedRejection, "adapter must retain the original supervisor rejection");
});
