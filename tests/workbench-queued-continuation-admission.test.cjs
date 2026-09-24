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

async function fixture(failure = null) {
  const folder = deferred(), runnerTerminal = deferred();
  const messages = [], missions = [], runnerCalls = [], logs = [], artifactOps = [];
  let folderCalls = 0;
  const recoveryOps = [], durableOps = [], checkpoints = [], queuedEvents = [];
  const recoveryMission = { id: "offline-recovery-mission", conversationId: "second", status: "RECOVERING",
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
    "./autonomous/turn-pump": { AutonomousTurnPump: forbidden("pump constructor") },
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
        checkpoint: input => {
          const event = input.state.missionEvent;
          if ((failure === "queue-write" && event === "AUTONOMOUS_TURN_QUEUED")
            || (failure === "dispatch-write" && event === "AUTONOMOUS_TURN_DISPATCHED"))
            throw new Error("original offline " + failure + " error");
          checkpoints.push(input); return { id: crypto.randomUUID(), sequence: checkpoints.length };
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


test("queued component continuation owns admission before ordinary submit writes USER", async () => {
  const f = await fixture();
  const scheduled = f.manager.resumePhase4Mission("queued-first", "WORKBENCH_PROCESS_LOST");
  const waiting = { count: f.manager.activeTurnCount(), conversation: f.manager.activeConversationId(),
    callbacks: f.queuedEvents.length, runnerCalls: f.runnerCalls.length };
  const ordinary = await capture(f.manager.submitTurn("first", "offline distinct ordinary input"));
  const beforeCallbackRunId = f.manager.active?.runId ?? null;
  await f.flushQueue();
  const observation = { kind: "ordinary-collision", scheduled, waiting,
    ordinaryAccepted: ordinary.accepted, ordinaryCode: ordinary.error?.code ?? null,
    userWrites: f.messages.filter(m => m.eventType === "USER").length,
    runnerCalls: f.runnerCalls.length,
    overwrittenOrdinaryRun: beforeCallbackRunId !== null && f.manager.active?.runId !== beforeCallbackRunId,
    countAfterCallback: f.manager.activeTurnCount(), queuedTokenReleased: f.manager.pendingContinuation == null,
    checkpointEvents: f.checkpoints.map(c => c.state.missionEvent), realNativeActions: 0, realDatabaseWrites: 0 };
  await f.settleRunner();
  observation.terminalBusyCount = f.manager.activeTurnCount();
  console.log("QUEUED_ADMISSION " + JSON.stringify(observation));
  assert.equal(scheduled, true);
  assert.deepEqual(waiting, { count: 1, conversation: "second", callbacks: 1, runnerCalls: 0 });
  assert.equal(ordinary.accepted, false); assert.equal(ordinary.error.code, "another_turn_active");
  assert.equal(observation.userWrites, 0); assert.equal(observation.runnerCalls, 1);
  assert.equal(observation.overwrittenOrdinaryRun, false);
  assert.equal(observation.countAfterCallback, 1); assert(observation.queuedTokenReleased);
  assert.deepEqual(observation.checkpointEvents, ["AUTONOMOUS_TURN_QUEUED", "AUTONOMOUS_TURN_DISPATCHED", "AUTONOMOUS_TURN_DISPATCH_COMPLETED"]);
});

test("queued continuation excludes different-Mission recovery and verifier before their preparation", async () => {
  const f = await fixture();
  assert.equal(f.manager.resumePhase4Mission("queued-first", "WORKBENCH_PROCESS_LOST"), true);
  const waitingCount = f.manager.activeTurnCount();
  const secondRecovery = f.manager.resumePhase4Mission("queued-second", "WORKBENCH_PROCESS_LOST");
  const completionCalls = [];
  f.manager.completion = { resume: id => {
    completionCalls.push(id); return { action: "TERMINAL", result: { gaps: [], reasonCode: "offline terminal", verificationId: "offline-verification" } };
  } };
  const verifierRecovery = f.manager.resumeVerification("queued-verifier");
  const callbacks = f.queuedEvents.length, recoveryPreparations = f.recoveryOps.length;
  await f.flushQueue();
  const observation = { kind: "recovery-collision", waitingCount, secondRecovery, verifierRecovery, callbacks, recoveryPreparations,
    verifierCalls: completionCalls.length, runnerCalls: f.runnerCalls.length,
    queuedTokenReleased: f.manager.pendingContinuation == null,
    checkpointEvents: f.checkpoints.map(c => c.state.missionEvent), realNativeActions: 0, realDatabaseWrites: 0 };
  await f.settleRunner();
  observation.terminalBusyCount = f.manager.activeTurnCount();
  console.log("QUEUED_ADMISSION " + JSON.stringify(observation));
  assert.equal(waitingCount, 1); assert.equal(secondRecovery, false); assert.equal(verifierRecovery, false);
  assert.equal(callbacks, 1); assert.equal(recoveryPreparations, 1);
  assert.equal(observation.verifierCalls, 0); assert.equal(observation.runnerCalls, 1); assert(observation.queuedTokenReleased);
});

for (const failure of ["queue-write", "dispatch-write"]) {
  test("queued admission preserves original " + failure + " failure and releases only its own reservation", async () => {
    const f = await fixture(failure);
    let thrown = null;
    try { f.manager.resumePhase4Mission("queued-failure", "WORKBENCH_PROCESS_LOST"); }
    catch (error) { thrown = error.message; }
    const waitingCount = f.manager.activeTurnCount();
    await f.flushQueue();
    const observation = { kind: failure, thrown, waitingCount, runnerCalls: f.runnerCalls.length,
      terminalBusyCount: f.manager.activeTurnCount(), queuedTokenReleased: f.manager.pendingContinuation == null,
      failureMessages: f.logs.filter(l => l.event === "autonomous.continuation_dispatch_failed").map(l => l.data.message),
      checkpointEvents: f.checkpoints.map(c => c.state.missionEvent), realNativeActions: 0, realDatabaseWrites: 0 };
    // Fresh unrelated ordinary input after the original failure is known, never retry the failed recovery.
    const fresh = await capture(f.manager.submitTurn("first", "offline new input after queue failure"));
    await f.settleRunner();
    observation.freshAccepted = fresh.accepted;
    console.log("QUEUED_ADMISSION " + JSON.stringify(observation));
    assert.equal(observation.runnerCalls, 0); assert.equal(observation.terminalBusyCount, 0);
    assert(observation.queuedTokenReleased); assert(fresh.accepted);
    if (failure === "queue-write") {
      assert.equal(thrown, "original offline queue-write error"); assert.equal(waitingCount, 0);
      assert.deepEqual(observation.checkpointEvents, []);
    } else {
      assert.equal(thrown, null); assert.equal(waitingCount, 1);
      assert.deepEqual(observation.failureMessages, ["original offline dispatch-write error"]);
      assert.deepEqual(observation.checkpointEvents, ["AUTONOMOUS_TURN_QUEUED", "AUTONOMOUS_TURN_DISPATCH_FAILED"]);
    }
  });
}
