"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const ts = require("../node_modules/typescript/lib/typescript.js");
const repoRoot = path.resolve(__dirname, "..");
function loadActualModules() {
  const cache = new Map();
  const permitted = new Set(["recovery.ts", "phase4-recovery.ts", "types.ts"]);
  function load(name) {
    assert(permitted.has(name), "Unexpected module: " + name);
    if (cache.has(name)) return cache.get(name);
    const filename = path.join(repoRoot, "src/workbench/mission", name);
    const source = fs.readFileSync(filename, "utf8");
    const result = ts.transpileModule(source, { fileName: filename,
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } });
    const module = { exports: {} }; cache.set(name, module.exports);
    vm.runInNewContext(result.outputText, {
      module, exports: module.exports, Error, Date,
      require(specifier) {
        if (specifier === "node:crypto") return require(specifier);
        if (specifier === "./phase4-recovery") return load("phase4-recovery.ts");
        if (specifier === "./types") return load("types.ts");
        throw new Error("Unexpected dependency: " + specifier);
      },
    }, { filename });
    return module.exports;
  }
  return load("recovery.ts").MissionRecoveryCoordinator;
}
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
async function scenario(change) {
  const Coordinator = loadActualModules();
  const mission = { id: "offline-backoff-" + change, status: "RECOVERING",
    ownerInstanceId: "offline-owner", leaseExpiresAt: new Date(Date.now() + 600000).toISOString(),
    fencingToken: 19, currentStepId: null, lastCheckpointSeq: 0 };
  const events = [], checkpoints = [], calls = { hook: 0, sleep: 0, flush: 0 }, pending = deferred();
  const repository = {
    database: { sqlite: { transaction(fn) { return () => {
      const eventCount = events.length, checkpointCount = checkpoints.length;
      try { return fn(); } catch (error) {
        events.length = eventCount; checkpoints.length = checkpointCount; throw error;
      }
    }; } } },
    getMission(id) { assert.equal(id, mission.id); return { ...mission }; },
    getMissionControl(id) { assert.equal(id, mission.id); return { paused: false, pauseRequested: false }; },
    listCheckpoints(id) { assert.equal(id, mission.id); return checkpoints.slice(); },
    recordRecoveryEvent(id, fence, eventType, plan) {
      assert.equal(id, mission.id); assert.equal(fence, mission.fencingToken);
      events.push({ eventType, plan: { ...plan }, fencingToken: fence });
      const checkpoint = { id: "checkpoint-" + (checkpoints.length + 1), sequence: checkpoints.length + 1,
        eventType: "MISSION_STATE_CHANGE", fencingToken: fence, state: { missionEvent: eventType, ...plan } };
      checkpoints.push(checkpoint); return checkpoint;
    },
    listOperations() { return []; }, listAttempts() { return []; }, listSteps() { return []; },
    listRecoveryEvents() { return events.slice(); },
    countRecoveryEvents(id, eventType) { return events.filter(e => e.eventType === eventType).length; },
    transitionMission() { throw new Error("Unexpected Mission transition"); },
    transitionStep() { throw new Error("Unexpected step transition"); },
  };
  // Use the product constructor so in-flight and settlement state cannot drift.
  // Inject only the bounded wait; no Bun.sleep, process or network is invoked.
  const coordinator = new Coordinator(repository, { flush() { calls.flush++; } }, {
    instanceId: "offline-owner", leaseMs: 60000, heartbeatMs: 20000,
    componentBudget: 1, overallBudget: 1,
    sleep(ms) { assert(Number.isFinite(ms) && ms > 0); calls.sleep++; return pending.promise; } });
  const plan = { missionId: mission.id, fromCheckpointSeq: 0, currentStepId: null,
    interruptedAttemptId: null, completedOperations: [], retryableOperations: [],
    verifyRequiredOperations: [], unknownOperations: [], recommendedAction: "RESUME_SAFE",
    failureDomain: "CODEX_CHILD_CRASH", recoveryAction: "RESUME_CODEX",
    recoveryLevel: 4, recoveryStrategy: "RESUME_COMPONENT", component: "codex-child",
    recoveryAttempt: 1, overallRecoveryAttempt: 1, fencingToken: 19 };
  // Offline port mirrors current manager's refusal of inactive Missions; it does not recover anything.
  const execution = coordinator.execute(plan, { resumeCodex() {
    calls.hook++; return ["RUNNING", "RECOVERING", "VERIFYING"].includes(mission.status);
  } }).then(value => ({ value }), error => ({ error }));
  assert.equal(calls.sleep, 1); assert.equal(calls.hook, 0);
  assert.equal(coordinator.activeRecoveryCount(), 1);
  if (change === "CANCELLED" || change === "WAITING_USER") mission.status = change;
  if (change === "expired") mission.leaseExpiresAt = "2000-01-01T00:00:00.000Z";
  if (change === "fenced") mission.fencingToken++;
  pending.resolve();
  const outcome = await execution;
  const observed = { change, calls, result: outcome.value?.status ?? null,
    error: outcome.error?.message ?? null, status: mission.status,
    events: events.map(e => e.eventType), activeRecoveries: coordinator.activeRecoveryCount() };
  console.log("BACKOFF_OBSERVATION " + JSON.stringify(observed));
  assert.equal(observed.activeRecoveries, 0); assert.equal(calls.flush, 1);
  assert.equal(coordinator.recoverySettlements.size, 0, "Original in-process settlement is released");
  if (change === "unchanged") {
    assert.equal(calls.hook, 1); assert.equal(outcome.value?.status, "RECOVERED");
    assert.deepEqual(observed.events, ["COMPONENT_RESTART_STARTED", "COMPONENT_RESTART_SUCCEEDED", "MISSION_RECOVERY_SUCCEEDED"]);
    assert.equal(coordinator.hasUnsettledComponentRecovery(mission.id), false);
  } else {
    assert.equal(calls.hook, 0, "No old recovery hook after backoff admission changed");
    assert.deepEqual(observed.events, ["COMPONENT_RESTART_STARTED"], "Preserve start; no retry/success after refused readmission");
    assert.equal(coordinator.hasUnsettledComponentRecovery(mission.id), true, "Unsettled start remains durable evidence");
    if (change === "expired") assert.match(outcome.error?.message ?? "", /owner is stale or lease expired/);
    else assert.equal(outcome.value?.status, "SKIPPED");
    if (change === "CANCELLED" || change === "WAITING_USER") assert.equal(mission.status, change);
  }
}
for (const change of ["CANCELLED", "WAITING_USER", "expired", "fenced", "unchanged"]) {
  test("actual recovery execute rechecks after backoff: " + change, () => scenario(change));
}

