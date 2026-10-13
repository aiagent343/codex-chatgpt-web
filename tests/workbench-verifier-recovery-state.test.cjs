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

async function fixture(missionStatus) {
  const folder = deferred(), runnerTerminal = deferred();
  const messages = [], missions = [], runnerCalls = [], logs = [], artifactOps = [];
  let folderCalls = 0;
  const recoveryOps = [], durableOps = [], checkpoints = [], queuedEvents = [];
  const recoveryMission = { id: "offline-recovery-mission", conversationId: "second", status: missionStatus,
    currentStepId: null, fencingToken: 1, lastCheckpointSeq: 0 };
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
    "./autonomous/turn-pump": { AutonomousTurnPump: forbidden("pump constructor"),
      AutonomousContinuationQueueWriteError: class extends Error {
        constructor() { throw new Error("Unexpected offline queue write error constructor"); }
      } },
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
  const context = vm.createContext({ Error, AbortController, Buffer });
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
        listCheckpoints: id => { assert.equal(id, recoveryMission.id); return [...checkpoints]; },
        checkpoint: (input, fencingToken) => {
          const checkpoint = { ...input, id: crypto.randomUUID(), sequence: checkpoints.length + 1, fencingToken };
          checkpoints.push(checkpoint); return checkpoint;
        },
        listAttempts: () => [{ id: "offline-verifier-attempt", component: "mission-verifier", status: "INTERRUPTED" }], getAcceptanceContract: () => ({ contractId: "offline-contract" }),
        getMissionControl: () => ({ paused: false, pauseRequested: false }),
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
    recoveryMission,
    manager, folder, messages, missions, runnerCalls, logs, artifactOps, recoveryOps, durableOps, checkpoints, queuedEvents, flushQueue,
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

for (const status of ["CANCELLED", "WAITING_USER", "RECOVERING"]) {
  test("verifier recovery reads current Mission state before queue admission: " + status, async () => {
    const f = await fixture(status);
    const completionCalls = [];
    // This port measures whether the actual manager enters completion processing.
    // It is not a real verifier, oracle, model turn, or durable Mission result.
    f.manager.completion = { resume: (id, cwd) => {
      completionCalls.push({ id, cwd });
      return { action: "WAITING_USER", result: { gaps: [], verificationId: "offline-verification" } };
    } };
    const originalMission = JSON.stringify(f.recoveryMission);
    // Actual component-recovery routing takes the saved candidate/verifier branch.
    const accepted = f.manager.resumePhase4Mission(f.recoveryMission.id, "WORKBENCH_PROCESS_LOST");
    const queuedBeforeCallback = f.queuedEvents.length;
    await f.flushQueue();
    const observation = { kind: status, accepted, queuedBeforeCallback, completionPortCalls: completionCalls.length,
      checkpointEvents: f.checkpoints.map(c => c.state.missionEvent),
      conversationWrites: f.messages.length, runnerCalls: f.runnerCalls.length,
      missionUnchanged: JSON.stringify(f.recoveryMission) === originalMission,
      durableWorkTurnCalls: f.durableOps.length, componentResumeCalls: f.recoveryOps.length,
      terminalBusyCount: f.manager.activeTurnCount(), tokenReleased: f.manager.pendingContinuation == null,
      realNativeActions: 0, realDatabaseWrites: 0 };
    console.log("VERIFIER_STATE " + JSON.stringify(observation));
    const eligible = status === "RECOVERING";
    assert.equal(accepted, eligible); assert.equal(queuedBeforeCallback, eligible ? 1 : 0);
    assert.equal(observation.completionPortCalls, eligible ? 1 : 0);
    assert.equal(observation.runnerCalls, 0); assert.equal(observation.durableWorkTurnCalls, 0);
    assert.equal(observation.componentResumeCalls, 0); assert(observation.missionUnchanged);
    assert.equal(observation.terminalBusyCount, 0); assert(observation.tokenReleased);
    if (!eligible) { assert.equal(observation.conversationWrites, 0); assert.deepEqual(observation.checkpointEvents, []); }
    else assert.deepEqual(observation.checkpointEvents,
      ["AUTONOMOUS_TURN_QUEUED", "AUTONOMOUS_TURN_DISPATCHED", "AUTONOMOUS_TURN_DISPATCH_COMPLETED"]);
  });
}

