"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");
const ts = require("../node_modules/typescript/lib/typescript.js");
const sourcePath = path.resolve(__dirname, "../src/workbench/manager.ts");
const model = "chatgpt-web/medium";
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const capture = promise => promise.then(value => ({ accepted: true, value }),
  error => ({ accepted: false, error }));
const forbidden = name => () => { throw new Error("Unexpected offline port: " + name); };

async function fixture(stopMode) {
  const folder = deferred(), runnerTerminal = deferred();
  const messages = [], missions = [], runnerCalls = [], logs = [], artifactOps = [];
  let folderCalls = 0;
  const recoveryOps = [], durableOps = [], checkpoints = [], queuedEvents = [];
  const recoveryMission = { id: "offline-recovery-mission", conversationId: "second", status: "RECOVERING",
    currentStepId: null, fencingToken: 1, lastCheckpointSeq: 0,
    ownerInstanceId: "offline-owner", leaseExpiresAt: "9999-01-01T00:00:00.000Z" };
  const ports = {
    "node:crypto": { createHash: crypto.createHash, randomUUID: crypto.randomUUID },
    "./database": { deterministicTitle: text => text.slice(0, 60), WorkbenchDatabase: forbidden("database constructor") },
    "./logging": { redactWorkbenchText: text => text, WorkbenchLogger: forbidden("logger constructor") },
    "../chatgpt-web-models": {
      CHATGPT_WEB_MODEL_ROUTES: [{ slug: model, adapterEffort: "medium" }],
      codexEffortForChatGptWebModel: () => "medium",
      resolveChatGptWebContextLimits: forbidden("context limits")
    },
    "./artifacts": {
      ArtifactService: forbidden("artifact constructor"),
      exactMarkdownSourceBindingRequired: forbidden("artifact binding"),
      resolveExactMarkdownSourceBinding: forbidden("artifact source")
    },
    "./mission/phase4-recovery": { classifyMissionFailure: forbidden("classify failure") },
    "./cwd": { existingAbsoluteDirectory: forbidden("directory lookup"), explicitWorkspaceDirectory: () => null },
    "./mission/completion": { MissionCompletionCoordinator: forbidden("completion constructor") },
    "./mission/acceptance": { parseModelVerifierDecision: forbidden("model verifier") },
    "./mission/control": { missionPublicState: (_repository, mission) => ({ id: mission.id, status: mission.status }), missionResumePhase: forbidden("resume phase") },
    "./known-folders": {
      KnownFolderResolutionError: class extends Error {},
      resolveWindowsKnownFolderAsync: name => {
        assert.equal(name, "Desktop"); folderCalls++; return folder.promise;
      }
    },
    "./mission/agent-loop-handoff": { parseCodexAgentLoopHandoff: forbidden("handoff") },
    "./autonomous/controller": { AutonomousModeController: forbidden("autonomous constructor") },
    "./autonomous/turn-pump": {
      AutonomousTurnPump: forbidden("pump constructor"),
      // These fixtures never fail the initial queue write. Keep that distinct
      // error import available without pretending to test its recovery branch.
      AutonomousContinuationQueueWriteError: class extends Error {
        constructor() { super(); forbidden("initial queue write error")(); }
      }
    },
    "./autonomous/recovery-controller": { MissionRecoveryController: forbidden("recovery constructor") },
    "./model-generation-recovery": { ModelGenerationRecoveryController: forbidden("generation recovery constructor") },
    "./mission/failure-diagnostics": {
      classifyMissionError: forbidden("mission error"),
      MissionFailureDiagnosticController: forbidden("diagnostics constructor"),
      normalizeModelProviderFailure: forbidden("provider failure")
    },
    "./model-router": {
      ModelRouter: forbidden("router constructor"), nextCorrectnessEscalation: forbidden("escalation"),
      classifyAdaptiveTask: () => ({ taskClass: "offline-admission" }),
      routeAdaptiveMission: () => ({
        selectedModel: model, requestedModel: model, reasoningEffort: "medium",
        verifierModel: model, routingReason: "offline port only", taskFeatures: {}
      })
    },
    "./runtime/durable-work-turn": { DurableWorkTurnCoordinator: forbidden("durable constructor") },
    "./mission/structured-final-projection": { projectStructuredFinalExactSerialization: forbidden("final projection") },
    "../artifacts/semantic-office-document": { isStructuredDocumentArtifactType: forbidden("document kind") },
    "./mission/tool-evidence": { effectiveToolResultStatus: forbidden("tool evidence") }
  };
  const source = fs.readFileSync(sourcePath, "utf8");
  const compiled = ts.transpileModule(source, {
    fileName: sourcePath, reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  });
  assert.deepEqual(compiled.diagnostics.filter(d => d.category === ts.DiagnosticCategory.Error), []);
  const context = vm.createContext({ Error, AbortController, Buffer,
    process: Object.freeze({ pid: 0, platform: "win32", cwd: forbidden("process cwd") }) });
  const module = new vm.SourceTextModule(compiled.outputText, { context, identifier: sourcePath });
  await module.link(specifier => {
    assert(Object.hasOwn(ports, specifier), "Unapproved import: " + specifier);
    const values = ports[specifier];
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    }, { context, identifier: "offline:" + specifier });
  });
  await module.evaluate();
  const manager = Object.create(module.namespace.ConversationManager.prototype);
  const conversations = new Map(["first", "second"].map(id => [id, {
    id, title: "Offline admission fixture", cwd: "C:/offline-fixture", model, effort: "medium",
    status: "idle", imported: false, resumable: true, archived: false, codexThreadId: null
  }]));
  Object.assign(manager, {
    active: null, pendingContinuation: null, pendingSubmissionConversationId: null, pendingSubmissionStopRequested: false, subscribers: new Map(), pendingCapacityRetries: new Map(),
    attachmentService: null, completion: null, missionRecoveryController: null, modelGenerationRecovery: null,
    failureDiagnostics: null, modelRouter: null, missionTurnPump: null,
    database: {
      getConversation: id => conversations.get(id),
      listMessages: id => messages.filter(m => m.conversationId === id),
      appendMessage: (conversationId, eventType, content, options) => {
        const message = { id: crypto.randomUUID(), conversationId, eventType, content, ...options };
        messages.push(message); return message;
      },
      updateConversation: (id, patch) => {
        const changed = { ...conversations.get(id), ...patch }; conversations.set(id, changed); return changed;
      }
    },
    artifacts: null,
    durableWorkTurns: {
      assessAutomaticMissionRecovery: id => { durableOps.push({ kind: "assess", id }); return { allowed: true }; },
      beginRecoveryContinuation: id => { durableOps.push({ kind: "prepare", id }); return { ordinal: 2 }; },
      beginExternal: () => ({ ordinal: 1 }),
      markDispatching: turn => durableOps.push({ kind: "dispatch", ordinal: turn.ordinal })
    },
    runner: { runTurn: async input => { runnerCalls.push(input); return runnerTerminal.promise; } },
    logger: { write: (level, event, data) => logs.push({ level, event, data }) },
    missionRecovery: {
      options: {}, repository: {
        adaptiveRoutingHistory: () => [],
        latestMissionForConversation: id => id === "second" ? recoveryMission : null,
        getMission: id => ({ ...recoveryMission, id }), isMissionPaused: () => false,
        latestCandidateFinal: () => ({ text: "offline candidate" }),
        listCheckpoints: id => checkpoints.filter(record => record.missionId === id),
        checkpoint: (input, fencingToken) => {
          const event = input.state.missionEvent;
          if (stopMode === "cancel-write" && event === "MISSION_STOP_RECONCILIATION_STARTED") {
            // One injected repository fault; record the original failed call without retrying it.
            stopMode = "cancel-write-consumed";
            throw new Error("original offline cancellation write error");
          }
          const record = { ...input, id: crypto.randomUUID(), sequence: checkpoints.length + 1, fencingToken };
          checkpoints.push(record); return record;
        },
        listAttempts: () => [], getAcceptanceContract: () => ({ contractId: "offline-contract" }),
        getMissionControl: () => ({ paused: true, resumePhase: "RUNNING" }),
        resumePausedMission: () => { recoveryOps.push("resume-paused"); return { mission: recoveryMission }; }
      },
      createTurnMission: input => {
        const result = { mission: { id: crypto.randomUUID() }, attempt: { id: crypto.randomUUID() } };
        missions.push({ input, result }); return result;
      },
      resumeAfterComponentFailure: id => {
        recoveryOps.push("resume-component");
        return { context: { mission: { ...recoveryMission, id }, step: { id: "offline-step" },
          attempt: { id: "offline-attempt", codexThreadId: "offline-thread" } }, prompt: "offline recovered continuation" };
      },
      blockUnsafeAutomaticRecovery: (id, reason) => recoveryOps.push({ kind: "blocked", id, reason }),
      ensureMissionLease: () => null,
      cancelConversationMissions: () => ({ cancelledMissionIds: [], waitingUserMissionIds: [] })
    }
  });

  // Full actual cancellation coordinator and types. Repository ports below are memory-only;
  // they do not claim SQLite durability, physical side effects, or native ownership.
  async function actualModule(relative, imports) {
    const file = path.resolve(__dirname, relative);
    const output = ts.transpileModule(fs.readFileSync(file, "utf8"), {
      fileName: file, reportDiagnostics: true,
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
    });
    assert.deepEqual(output.diagnostics.filter(d => d.category === ts.DiagnosticCategory.Error), []);
    const loaded = new vm.SourceTextModule(output.outputText, { context, identifier: file });
    await loaded.link(specifier => {
      assert(Object.hasOwn(imports, specifier), "Unapproved cancellation import: " + specifier);
      const values = imports[specifier];
      if (values instanceof vm.Module) return values;
      return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [key, value] of Object.entries(values)) this.setExport(key, value);
      }, { context });
    });
    await loaded.evaluate(); return loaded;
  }
  const types = await actualModule("../src/workbench/mission/types.ts", {});
  const cancelModule = await actualModule("../src/workbench/mission/post-tool-recovery.ts", {
    "node:crypto": { createHash: crypto.createHash, randomUUID: crypto.randomUUID, randomBytes: crypto.randomBytes },
    "../../adapters/chatgpt-web/environment": {
      extractChatGptTurnEnvironment: forbidden("environment"), extractChatGptTurnIdentity: forbidden("identity")
    },
    "./types": types,
    "./acceptance": { createAcceptanceContract: forbidden("acceptance contract") },
    "./agent-loop-progress": {
      deriveAgentLoopOperationBudget: forbidden("operation budget"), deriveAgentLoopProgress: forbidden("loop progress")
    },
    "../autonomous/repair-escalation": { currentAutonomousRepairToolPolicy: forbidden("repair policy") }
  });
  const operation = { id: "offline-operation", status: "DISPATCHED",
    safetyClass: stopMode === "unsafe" ? "NON_IDEMPOTENT_SIDE_EFFECT" : "READ_ONLY" };
  const transitions = [], cancelCalls = [];
  const repository = manager.missionRecovery.repository;
  Object.assign(repository, {
    getMission: id => id === recoveryMission.id ? { ...recoveryMission } : null,
    listMissionsForConversation: id => id === "second" ? [{ ...recoveryMission }] : [],
    listOperations: () => [{ ...operation }],
    transitionOperation: (id, status, fence, details) => {
      assert.equal(id, operation.id); assert.equal(fence, 1);
      Object.assign(operation, { status, ...details }); transitions.push({ id, status, details });
      return { ...operation };
    },
    transitionMission: (id, status, fence) => {
      assert.equal(id, recoveryMission.id); assert.equal(fence, 1);
      recoveryMission.status = status; transitions.push({ id, status });
      return { ...recoveryMission };
    },
    acquireMissionLease: forbidden("lease acquisition")
  });
  const coordinator = Object.create(cancelModule.namespace.PostToolRecoveryCoordinator.prototype);
  Object.assign(coordinator, { repository, instanceId: "offline-owner" });
  manager.missionRecovery.cancelConversationMissions = id => {
    cancelCalls.push(id); return coordinator.cancelConversationMissions(id);
  };

  const pumpPath = path.resolve(__dirname, "../src/workbench/autonomous/turn-pump.ts");
  const compiledPump = ts.transpileModule(fs.readFileSync(pumpPath, "utf8"), {
    fileName: pumpPath, reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  });
  assert.deepEqual(compiledPump.diagnostics.filter(d => d.category === ts.DiagnosticCategory.Error), []);
  const pumpImports = {
    "node:crypto": { randomUUID: crypto.randomUUID },
    "../mission/agent-loop-handoff": { parseCodexAgentLoopHandoff: forbidden("pump handoff") },
    "./repair-escalation": { AutonomousRepairEscalationLayer: forbidden("pump repair constructor") }
  };
  const pumpModule = new vm.SourceTextModule(compiledPump.outputText, { context, identifier: pumpPath });
  await pumpModule.link(specifier => {
    assert(Object.hasOwn(pumpImports, specifier), "Unapproved pump import: " + specifier);
    const values = pumpImports[specifier];
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    }, { context });
  });
  await pumpModule.evaluate();
  const pump = Object.create(pumpModule.namespace.AutonomousTurnPump.prototype);
  Object.assign(pump, { pendingMissions: new Set(), recovery: manager.missionRecovery,
    dispatchEvent: event => queuedEvents.push(event) });
  manager.autonomousMode = {
    enabled: true, dispatchContinuation: (input, dispatch) => pump.dispatchContinuation(input, dispatch),
    createMission: input => manager.missionRecovery.createTurnMission(input),
    initialTurnPrompt: (_id, prompt) => prompt, checkpointAutoCompactTokenLimit: () => undefined
  };
  const flushQueue = async () => {
    for (const event of queuedEvents.splice(0)) event();
    await new Promise(resolve => setImmediate(resolve));
  };
  return {
    manager, folder, messages, missions, runnerCalls, logs, artifactOps, recoveryOps, durableOps, checkpoints, queuedEvents, flushQueue,
    recoveryMission, operation, transitions, cancelCalls,
    folderCalls: () => folderCalls,
    // Explicit offline terminal result; no process is started or stopped.
    settleRunner: async () => {
      runnerTerminal.resolve({ cancelled: true, exitCode: 1, threadId: null, stderr: "" });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(logs.filter(l => l.event === "turn.failed").length, 0);
      assert.equal(logs.filter(l => l.event === "turn.completed").length, runnerCalls.length);
      assert.equal(manager.activeTurnCount(), 0);
    }
  };
}

for (const stopMode of ["safe", "unsafe", "cancel-write"]) {
  test("queued stop prevents callback execution while preserving " + stopMode + " reconciliation", async () => {
    const f = await fixture(stopMode);
    const scheduled = f.manager.resumePhase4Mission(f.recoveryMission.id, "WORKBENCH_PROCESS_LOST");
    let stopped = null, stopError = null;
    try { stopped = f.manager.stopTurn("second"); }
    catch (error) { stopError = error.message; }
    const waiting = { busy: f.manager.activeTurnCount(), tokenHeld: f.manager.pendingContinuation != null,
      runnerCalls: f.runnerCalls.length, callbacks: f.queuedEvents.length,
      conversationStatus: f.manager.database.getConversation("second").status };
    await f.flushQueue();
    const observation = { kind: stopMode, scheduled, stopped, stopError, waiting,
      cancelCalls: f.cancelCalls.length, missionStatus: f.recoveryMission.status,
      operationStatus: f.operation.status, operationOutput: f.operation.output ?? null,
      runnerCalls: f.runnerCalls.length, busyAfterCallback: f.manager.activeTurnCount(),
      tokenReleased: f.manager.pendingContinuation == null,
      checkpointEvents: f.checkpoints.map(c => c.state.missionEvent),
      failureMessages: f.logs.filter(l => l.event === "autonomous.continuation_dispatch_failed").map(l => l.data.message),
      realNativeActions: 0, realDatabaseWrites: 0 };
    // Settle only the offline runner port if the old defect started it; not a retry or a real stop.
    await f.settleRunner();
    observation.terminalBusyCount = f.manager.activeTurnCount();
    console.log("QUEUED_STOP " + JSON.stringify(observation));
    assert.equal(scheduled, true);
    assert.equal(waiting.busy, 1); assert(waiting.tokenHeld);
    assert.equal(waiting.callbacks, 1); assert.equal(waiting.runnerCalls, 0);
    assert.equal(observation.cancelCalls, 1);
    if (stopMode === "cancel-write") {
      assert.equal(stopped, null); assert.equal(stopError, "original offline cancellation write error");
      assert.equal(observation.missionStatus, "RECOVERING"); assert.equal(observation.operationStatus, "DISPATCHED");
    } else {
      assert.equal(stopped, true); assert.equal(stopError, null);
      assert.equal(waiting.conversationStatus, "stopping");
      assert.equal(observation.missionStatus, stopMode === "unsafe" ? "WAITING_USER" : "CANCELLED");
      assert.equal(observation.operationStatus, stopMode === "unsafe" ? "UNKNOWN" : "CANCELLED");
      if (stopMode === "unsafe") assert.equal(observation.operationOutput.requiresUserDecision, true);
    }
    assert.equal(observation.runnerCalls, 0);
    assert.equal(observation.busyAfterCallback, 0); assert(observation.tokenReleased);
    assert(observation.checkpointEvents.includes("AUTONOMOUS_TURN_QUEUED"));
    assert(observation.checkpointEvents.includes("AUTONOMOUS_TURN_DISPATCH_FAILED"));
    assert(!observation.checkpointEvents.includes("AUTONOMOUS_TURN_DISPATCH_COMPLETED"));
    assert.deepEqual(observation.failureMessages, ["Queued continuation was stopped before execution."]);
    assert.equal(observation.terminalBusyCount, 0);
  });
}
