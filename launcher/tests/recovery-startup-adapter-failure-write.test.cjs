const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { randomUUID } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");

test("unproved cleanup stays quarantined when the failure record cannot be written", async () => {
  const denied = () => { throw new Error("UNADMITTED_NATIVE_OR_DISK_DELEGATE"); };
  const primary = new Error("fixture original owner confirmation rejection");
  const cleanup = new Error("fixture abort returned no cleanup proof");
  const recordError = new Error("fixture original failure record write rejection");
  const probeStop = new Error("fixture stops any incorrectly admitted next phase");
  const calls = { starts: [], abort: 0, confirm: 0, prepare: 0 };
  const files = new Map(), writeAttempts = [], plans = {};
  const installation = randomUUID();
  const stateHash = "a".repeat(64), runtimeHash = "b".repeat(64), planHash = "c".repeat(64);
  let candidateOwner;
  for (const phase of ["candidate", "rollback", "previous-runtime"]) {
    const operation = randomUUID();
    const admission = { verifyRecoveryPreparation() {},
      recoveryDatabaseCheckpoint: "fixture-database", recoveryStorageCheckpoint: "fixture-storage" };
    const supervisor = {
      recoveryOwnerOperationIdentity: operation,
      verifyRecoveryPreparation: admission.verifyRecoveryPreparation,
      recoveryDatabaseCheckpoint: admission.recoveryDatabaseCheckpoint,
      recoveryStorageCheckpoint: admission.recoveryStorageCheckpoint,
      async beginRecoveryStartup(value) {
        assert.equal(value, operation); calls.starts.push(phase);
        if (phase !== "candidate") throw probeStop;
        this.daemon = { fixtureOnly: true };
        candidateOwner = { fixtureOnly: true };
        return { owner: candidateOwner, ready: Promise.resolve({ fixtureOnly: true }) };
      },
      async abortRecoveryStartup(value, owner) {
        assert.equal(phase, "candidate"); assert.equal(value, operation);
        assert.equal(owner, candidateOwner); calls.abort += 1;
        // A missing JS child pointer does not prove the aborted lifecycle settled.
        this.daemon = null;
        throw cleanup;
      },
    };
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
      existsSync: name => files.has(name), readFileSync: denied,
      writeFileSync(name, text, options) {
        assert.equal(options.flag, "wx"); assert(!files.has(name));
        const parsed = JSON.parse(text);
        writeAttempts.push({ name, text, parsed });
        if (parsed.phase === "candidate" && name.endsWith("-adapter-failed.json")) throw recordError;
        files.set(name, text);
      },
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
      confirmWindowsRecoveryOwner(options) {
        assert.equal(options.owner, candidateOwner); calls.confirm += 1; throw primary;
      },
    },
    "./recovery-checkpoint-reader.cjs": {
      readRecoveryStartupCheckpoint: () => ({ databaseCheckpointSha256: "fixture-database",
        storageCheckpointSha256: "fixture-storage", state: { fixtureOnly: true } }),
    },
    "./recovery-checkpoint.cjs": { digest: () => stateHash },
  };
  const context = vm.createContext({ module: { exports: {} }, Error, AggregateError,
    AbortController, structuredClone, process: Object.freeze({ platform: "win32" }),
    setTimeout: denied, clearTimeout: denied,
    require(name) { assert(Object.hasOwn(dependencies, name)); return dependencies[name]; },
  });
  const source = fs.readFileSync(path.join(__dirname, "../electron/windows-recovery-startup-adapters.cjs"), "utf8");
  new vm.Script(source, { filename: "windows-recovery-startup-adapters.cjs" }).runInContext(context);
  const api = context.module.exports, adapters = api.createWindowsRecoveryStartupAdapters(plans);
  assert(api.isWindowsRecoveryStartupAdapters(adapters));
  let rejected;
  try { await adapters.startRuntime(plans.candidate.startupOptions); } catch (error) { rejected = error; }
  assert.equal(plans.candidate.runtimeSupervisor.daemon, null);
  const failedAttempt = writeAttempts.find(x => x.name.endsWith("-adapter-failed.json"));
  assert.equal(failedAttempt.parsed.cleanupProved, false);
  assert.equal(failedAttempt.parsed.replayAllowed, false);
  assert(!files.has(failedAttempt.name));
  await assert.rejects(adapters.startRuntime(plans.candidate.startupOptions), /failed closed/);
  await assert.rejects(adapters.startRollbackRuntime(plans.rollback.startupOptions), /failed closed/);
  const observation = {
    calls, writeAttempts, publishedMemoryFiles: [...files], failedRecordAbsent: !files.has(failedAttempt.name),
    rejectedIsRecordError: rejected === recordError, code: rejected?.code || null,
    causeIsAggregate: rejected?.cause instanceof AggregateError,
    primaryPreserved: rejected?.cause?.errors?.[0] === primary,
    recordErrorPreserved: rejected?.cause?.errors?.[1] === recordError,
    aggregateCauseIsPrimary: rejected?.cause?.cause === primary,
    scope: "Complete production adapter with fake lifecycle/checkpoint/memory FS delegates; no real native or disk publication",
  };
  console.log("FAILURE_WRITE_OBSERVATION_BASE64 " + Buffer.from(JSON.stringify(observation)).toString("base64"));
  assert.deepEqual(calls, { starts: ["candidate"], abort: 1, confirm: 1, prepare: 1 },
    "no different phase may start after unproved cleanup, even if recording that failure throws");
  assert.equal(writeAttempts.length, 2);
  assert.equal(files.size, 1);
  assert.equal(rejected.code, "recovery_startup_cleanup_unproved");
  assert.equal(rejected.message, "Recovery startup adapter failed closed; no automatic replay");
  assert(rejected.cause instanceof AggregateError);
  assert.equal(rejected.cause.cause, primary);
  assert.equal(rejected.cause.errors[0], primary);
  assert.equal(rejected.cause.errors[1], recordError);
});
